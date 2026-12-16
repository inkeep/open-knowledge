import type {
  OkMenuRendererSnapshot,
  OkMenuUiDispatchRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { setStoreOwnsDocIdentity } from '@/lib/doc-identity-capability-store';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { subscribeSyncedFolderActive, syncedFolderActive } from '@/lib/synced-folder';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import {
  brainWindow,
  type Platform,
  rendererSnapshot,
} from '../../tests/foundation/native-menu-window.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { AppMenubar } from './AppMenubar';

function installBridge(
  platform: Platform | 'darwin',
  snapshot?: OkMenuRendererSnapshot,
  ptyAvailable = false,
) {
  const dispatch = vi.fn(async (request: OkMenuUiDispatchRequest) =>
    request.kind === 'query' ? snapshot : undefined,
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...window.okDesktop,
      platform,
      windowKind: 'main',
      config: { ptyAvailable },
      terminal: {},
      menu: { dispatch },
    },
  });
  return dispatch;
}

function renderMenubar() {
  render(
    <SingleFileModeProvider>
      <AppMenubar />
    </SingleFileModeProvider>,
  );
}

async function openMenu(name: string) {
  const trigger = screen.getByRole('menuitem', { name });
  await userEvent.click(trigger);
  return waitFor(() => {
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    return screen.getByRole('menu', { name });
  });
}

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('the web host has no drawn menubar', () => {
  renderMenubar();
  expect(screen.queryByRole('menubar')).toBeNull();
});

test('macOS uses the native menubar instead of drawing one', () => {
  installBridge('darwin');
  renderMenubar();
  expect(screen.queryByRole('menubar')).toBeNull();
});

describe('Help menu', () => {
  test.each([
    ['win32', 'About OpenKnowledge'],
    ['linux', 'About'],
  ] as const)('lists Help and resources in order on %s', async (platform, about) => {
    installBridge(platform);
    renderMenubar();
    const menu = await openMenu('Help');

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'OpenKnowledge on GitHub',
      'Documentation',
      'Join us on Discord',
      'Report a bug…Ctrl+Shift+D',
      'Send feedback…',
      about,
    ]);
  });

  const actions = [
    ['win32', /^Report a bug…/, { kind: 'menu-action', action: 'report-bug' }],
    ['win32', 'Send feedback…', { kind: 'menu-action', action: 'send-feedback' }],
    ['win32', 'Documentation', { kind: 'command', command: 'open-docs' }],
    ['win32', 'Join us on Discord', { kind: 'command', command: 'open-discord' }],
    ['win32', 'About OpenKnowledge', { kind: 'role', role: 'about' }],
    ['linux', 'About', { kind: 'role', role: 'about' }],
  ] as const satisfies readonly (readonly [Platform, string | RegExp, OkMenuUiDispatchRequest])[];

  test.each(actions)(
    'on %s selecting %s dispatches its Help action',
    async (platform, name, request) => {
      const dispatch = installBridge(platform);
      renderMenubar();
      const menu = await openMenu('Help');

      await userEvent.click(within(menu).getByRole('menuitem', { name }));

      expect(dispatch).toHaveBeenCalledWith(request);
    },
  );
});

test.each([
  ['win32', 'Reveal in File Explorer'],
  ['linux', 'Open containing folder'],
] as const)('on %s the File menu dispatches Reveal from %s', async (platform, name) => {
  const dispatch = installBridge(platform, rendererSnapshot(brainWindow(platform)));
  renderMenubar();

  const fileMenu = within(await openMenu('File'));
  await fileMenu.findByRole('menuitem', { name: 'Set up OpenKnowledge integrations…' });
  await userEvent.click(fileMenu.getByRole('menuitem', { name }));

  expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'reveal-in-finder' });
});

test.each([
  ['win32', 'Reveal in File Explorer'],
  ['linux', 'Open containing folder'],
] as const)(
  'on %s a Cloud-only File menu keeps only Relative path available',
  async (platform, revealLabel) => {
    const dispatch = installBridge(platform, {
      ...rendererSnapshot(brainWindow(platform)),
      localFs: false,
    });
    renderMenubar();

    const fileMenu = within(await openMenu('File'));
    await fileMenu.findByRole('menuitem', { name: 'Set up OpenKnowledge integrations…' });
    const reveal = fileMenu.getByRole('menuitem', { name: revealLabel });
    const openWithAi = fileMenu.getByRole('menuitem', { name: 'Open with AI' });
    await userEvent.click(fileMenu.getByRole('menuitem', { name: 'Copy path' }));
    const pathMenu = within(await screen.findByRole('menu', { name: 'Copy path' }));
    const full = pathMenu.getByRole('menuitem', { name: 'Full path' });
    const relative = pathMenu.getByRole('menuitem', { name: 'Relative path' });

    expect.soft(reveal).toHaveAttribute('aria-disabled', 'true');
    expect.soft(openWithAi).toHaveAttribute('aria-disabled', 'true');
    expect.soft(full).toHaveAttribute('aria-disabled', 'true');
    expect(relative).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(relative);
    expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'copy-relative-path' });
  },
);

test('a Cloud File menu gains Reveal when its folder starts syncing', async () => {
  const host = installDesktopCloudHost({ bound: false, platform: 'linux', agent: 'running' });
  onTestFinished(host.uninstall);
  onTestFinished(subscribeSyncedFolderActive(() => {}));
  const dispatch = installBridge('linux', {
    ...rendererSnapshot(brainWindow('linux')),
    localFs: false,
  });
  renderMenubar();

  const fileMenu = within(await openMenu('File'));
  await fileMenu.findByRole('menuitem', { name: 'Set up OpenKnowledge integrations…' });
  const reveal = fileMenu.getByRole('menuitem', { name: 'Open containing folder' });
  expect.soft(reveal).toHaveAttribute('aria-disabled', 'true');

  await act(() => host.setBound(true));
  await expect.poll(syncedFolderActive).toBe(true);
  expect(reveal).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(reveal);
  expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'reveal-in-finder' });
});

describe('File menu duplication', () => {
  afterEach(() => {
    setStoreOwnsDocIdentity(false);
    __resetFileOpsCapabilityStoreForTests();
  });

  test.each([
    ['a disk-backed server', false, DISK_FILE_OPS_CAPABILITIES],
    [
      'a store-backed server that offers Duplicate',
      true,
      { ...DISK_FILE_OPS_CAPABILITIES, duplicate: true, upload: false },
    ],
    [
      'a server that can duplicate documents only',
      false,
      { ...DISK_FILE_OPS_CAPABILITIES, assetDuplicate: false },
    ],
  ] as const)(
    'offers Duplicate for a document on %s',
    async (_name, storeOwnsIdentity, capabilities) => {
      setStoreOwnsDocIdentity(storeOwnsIdentity);
      setFileOpsCapabilities(capabilities, storeOwnsIdentity);
      installBridge('linux', rendererSnapshot(brainWindow('linux')));
      renderMenubar();
      const menu = within(await openMenu('File'));
      await expect
        .poll(() => menu.getByRole('menuitem', { name: 'Rename' }).getAttribute('aria-disabled'))
        .not.toBe('true');

      const duplicate = menu.getByRole('menuitem', { name: 'Duplicate Ctrl+D' });
      expect(duplicate).not.toHaveAttribute('aria-disabled', 'true');
      expect(within(duplicate).queryByText('Unavailable on this server')).toBeNull();
    },
  );

  test.each([
    ['a document', { kind: 'doc', identifier: 'notes/today.md' }, true, { duplicate: false }],
    [
      'an asset',
      { kind: 'asset', identifier: 'images/cover.png' },
      false,
      { assetDuplicate: false },
    ],
  ] as const)(
    'explains why Duplicate is disabled for %s',
    async (_name, activeTarget, storeOwnsIdentity, capabilities) => {
      setStoreOwnsDocIdentity(storeOwnsIdentity);
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, ...capabilities }, storeOwnsIdentity);
      installBridge('linux', rendererSnapshot(brainWindow('linux', { activeTarget })));
      renderMenubar();
      const menu = within(await openMenu('File'));

      const duplicate = await menu.findByRole('menuitem', {
        name: 'Duplicate is unavailable on this server',
      });
      expect(duplicate).toHaveAttribute('aria-disabled', 'true');
      expect(within(duplicate).getByText('Unavailable on this server')).toBeVisible();
    },
  );

  test('dispatches Duplicate for an asset when the server offers it', async () => {
    const snapshot = rendererSnapshot(
      brainWindow('linux', {
        activeTarget: { kind: 'asset', identifier: 'images/cover.png' },
      }),
    );
    const dispatch = installBridge('linux', snapshot);
    renderMenubar();
    const menu = within(await openMenu('File'));
    const openWithAi = menu.getByRole('menuitem', { name: 'Open with AI' });
    await expect.poll(() => openWithAi.getAttribute('aria-disabled')).toBe('true');

    await userEvent.click(menu.getByRole('menuitem', { name: 'Duplicate Ctrl+D' }));

    expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'duplicate' });
  });
});

describe('View menu', () => {
  test('starts with Back and Forward, shows their shortcuts, and sends each action once', async () => {
    const dispatch = installBridge('win32');
    renderMenubar();
    const menu = await openMenu('View');
    const items = within(menu).getAllByRole('menuitem');
    expect(items.slice(0, 2).map((item) => item.textContent)).toEqual([
      'BackAlt+Left',
      'ForwardAlt+Right',
    ]);

    await userEvent.click(within(menu).getByRole('menuitem', { name: /^Back/ }));
    await userEvent.click(
      within(await openMenu('View')).getByRole('menuitem', { name: /^Forward/ }),
    );

    expect(dispatch.mock.calls.filter(([request]) => request.kind !== 'query')).toEqual([
      [{ kind: 'menu-action', action: 'navigate-back' }],
      [{ kind: 'menu-action', action: 'navigate-forward' }],
    ]);
  });

  test('a capable Linux window shows the Terminal shortcut and dispatches the toggle', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux'));
    const dispatch = installBridge('linux', snapshot, true);
    renderMenubar();
    const item = within(await openMenu('View')).getByRole('menuitem', {
      name: 'Show Terminal Ctrl+J',
    });

    await userEvent.click(item);

    expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'toggle-terminal' });
  });

  test('a visible Terminal offers Hide Terminal', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux'));
    installBridge(
      'linux',
      { ...snapshot, viewMenuState: { ...snapshot.viewMenuState, terminalVisible: true } },
      true,
    );
    renderMenubar();
    const menu = within(await openMenu('View'));

    expect(await menu.findByRole('menuitem', { name: 'Hide Terminal Ctrl+J' })).toBeVisible();
  });

  test.each([false, true])(
    'on Windows, PTY availability %s determines the Terminal offer',
    async (terminalCapable) => {
      installBridge(
        'win32',
        rendererSnapshot(brainWindow('win32', { terminalCapable })),
        terminalCapable,
      );
      renderMenubar();
      const menu = within(await openMenu('View'));
      await menu.findByRole('menuitem', { name: 'Toggle Developer Tools' });

      expect(menu.queryByRole('menuitem', { name: /^(Show|Hide) Terminal/ }) !== null).toBe(
        terminalCapable,
      );
    },
  );

  test('the View menu offers to hide the document panel and not the editor', async () => {
    installBridge('linux', rendererSnapshot(brainWindow('linux')));
    renderMenubar();
    const menu = within(await openMenu('View'));

    expect(await menu.findByRole('menuitem', { name: /^Hide document panel/ })).toBeVisible();
    expect(menu.queryByRole('menuitem', { name: /Editor/ })).toBeNull();
  });

  test('omits Simulate Offline when the build does not offer it', async () => {
    const { simulatedOffline: _simulatedOffline, ...snapshot } = rendererSnapshot(
      brainWindow('win32'),
    );
    installBridge('win32', snapshot);
    renderMenubar();
    const menu = within(await openMenu('View'));
    await menu.findByRole('menuitem', { name: 'Toggle Developer Tools' });

    expect(menu.queryByRole('menuitemcheckbox', { name: 'Simulate Offline' })).toBeNull();
  });

  test('selecting the checked Simulate Offline item sends its command and closes the menu', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux', { simulatedOffline: true }));
    const dispatch = installBridge('linux', snapshot);
    renderMenubar();
    const menu = await openMenu('View');
    const item = await within(menu).findByRole('menuitemcheckbox', {
      name: 'Simulate Offline',
      checked: true,
    });

    await userEvent.click(item);

    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'toggle-simulate-offline' });
    await expect.poll(() => screen.queryByRole('menu', { name: 'View' })).toBeNull();
  });
});

describe('drawn menu and window chrome', () => {
  withAppStylesheet();

  test('hides the Help menu during bug-report capture', async () => {
    installBridge('win32');
    renderMenubar();
    const menu = await openMenu('Help');
    expect(menu).toBeVisible();

    const html = document.documentElement;
    onTestFinished(() => html.removeAttribute('data-bug-report-capturing'));
    html.setAttribute('data-bug-report-capturing', '');
    expect(menu).not.toBeVisible();
  });

  test('the window drag strip can receive a click to dismiss the open menu', async () => {
    installBridge('win32');
    const { getByTestId } = render(
      <div className="flex items-center">
        <AppMenubar />
        <div
          data-electron-drag=""
          data-testid="drag-strip"
          className="h-8 flex-1 [-webkit-app-region:drag]"
        />
      </div>,
    );
    const dragStrip = getByTestId('drag-strip');
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('drag');

    await openMenu('View');
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('no-drag');
    await userEvent.click(dragStrip);

    await expect.poll(() => screen.queryByRole('menu', { name: 'View' })).toBeNull();
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('drag');
  });
});

test('arrow keys move through items and across menus, and Escape returns focus', async () => {
  installBridge('win32', rendererSnapshot(brainWindow('win32', { canChangeSpellCheck: false })));
  renderMenubar();
  const menubar = within(screen.getByRole('menubar'));
  const file = menubar.getByRole('menuitem', { name: 'File' });
  const edit = menubar.getByRole('menuitem', { name: 'Edit' });

  await userEvent.tab();
  expect(file).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  const fileMenu = within(await screen.findByRole('menu', { name: 'File' }));
  await expect
    .poll(() => document.activeElement)
    .toBe(fileMenu.getByRole('menuitem', { name: /^New file/ }));
  await userEvent.keyboard('{ArrowDown}');
  expect(fileMenu.getByRole('menuitem', { name: /^New folder/ })).toHaveFocus();

  await userEvent.keyboard('{ArrowRight}');
  const editMenu = await screen.findByRole('menu', { name: 'Edit' });
  await expect.poll(() => document.activeElement?.getAttribute('role')).toBe('menu');
  expect(editMenu).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  expect(within(editMenu).getByRole('menuitem', { name: /^Undo/ })).toHaveFocus();
  await userEvent.keyboard('{Escape}');

  await expect.poll(() => screen.queryByRole('menu')).toBeNull();
  await expect.poll(() => document.activeElement).toBe(edit);
});

test.each([
  { direction: 'right', from: 'File', to: 'Edit', key: '{ArrowRight}' },
  { direction: 'left', from: 'Edit', to: 'File', key: '{ArrowLeft}' },
])(
  'Escape returns focus to $to after switching $direction with overlapping menu exits',
  async ({ direction, from, to, key }) => {
    installBridge('win32', rendererSnapshot(brainWindow('win32', { canChangeSpellCheck: false })));
    renderMenubar();
    const menubar = within(screen.getByRole('menubar'));
    const trigger = menubar.getByRole('menuitem', { name: to });

    const holdExit = (popup: HTMLElement) => {
      popup.style.animation = 'none';
      popup.style.transition = 'none';
      const animation = popup.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 1 });
      animation.pause();
      animation.currentTime = 0;
      onTestFinished(() => animation.cancel());
      return animation;
    };

    await userEvent.tab();
    if (direction === 'left') await userEvent.keyboard('{ArrowRight}');
    expect(menubar.getByRole('menuitem', { name: from })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    const previous = await screen.findByRole('menu', { name: from });
    const firstItem = within(previous).getByRole('menuitem', {
      name: from === 'File' ? /^New file/ : /^Undo/,
    });
    await expect.poll(() => document.activeElement).toBe(firstItem);
    const previousExit = holdExit(previous);

    await userEvent.keyboard(key);
    const current = await screen.findByRole('menu', { name: to });
    await expect.poll(() => document.activeElement).toBe(current);
    await userEvent.keyboard('{ArrowDown}');
    expect(current.contains(document.activeElement)).toBe(true);
    const currentExit = holdExit(current);
    await userEvent.keyboard('{Escape}');

    expect(previous).toBeInTheDocument();
    expect(current).toBeInTheDocument();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        currentExit.finish();
        previousExit.finish();
        resolve();
      });
    });
    await waitFor(() => {
      expect(previous).not.toBeInTheDocument();
      expect(current).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  },
);
