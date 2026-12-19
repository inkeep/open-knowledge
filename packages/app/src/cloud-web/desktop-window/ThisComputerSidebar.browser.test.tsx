import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getBrainScope } from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { sidebarBrainRowLocator } from '../shell-brain-tree.test-helper';
import { setShellSidebarSavedOpen } from '../shell-sidebar-preference';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';

beforeEach(() => {
  startPageSessionAfresh();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function openSignedOutDesktop(startAddress: string) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress,
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(BRAIN_ID, 'Atlas')],
        nextCursor: null,
      }));
    },
  });
}

function openThisMac(account: 'signed in' | 'signed out', startAddress: string) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress,
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => account === 'signed in');
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(BRAIN_ID, 'Atlas')],
        nextCursor: null,
      }));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const)
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
    },
    beforeStart: answerBackgroundProcessSettings,
  });
}

function answerBackgroundProcessSettings() {
  const host = window.okDesktop?.cloud?.backgroundHost;
  if (!host) throw new Error('Desktop test requires a background host');
  Object.assign(host, { addresses: async () => null });
}

function thisMacSidebar() {
  const sidebar = page.getByRole('navigation', { name: 'Workspace' });
  return {
    switcher: sidebar.getByRole('button', { name: /^This Mac\b/ }),
    home: sidebar.getByRole('link', { name: 'Home', exact: true }),
    settings: sidebar.getByRole('link', { name: 'Settings', exact: true }),
    brains: sidebar.getByText('Brains', { exact: true }),
  };
}

function inReadingOrder(...elements: Element[]): boolean {
  return elements.every((element, index) => {
    const next = elements[index + 1];
    return (
      next === undefined ||
      (element.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  });
}

test.each(['signed in', 'signed out'] as const)(
  "%s, This Mac's Home sidebar lists Home then Settings between the switcher and the brains",
  async (account) => {
    const opened = await openThisMac(account, '/this-device/');
    await opened.shownAt('/this-device/');
    const { switcher, home, settings, brains } = thisMacSidebar();

    await expect.element(home).toBeVisible();
    await expect.element(settings).toBeVisible();
    await expect
      .poll(() =>
        inReadingOrder(switcher.element(), home.element(), settings.element(), brains.element()),
      )
      .toBe(true);
  },
);

test.each(['signed in', 'signed out'] as const)(
  "%s, a brain's page keeps Home then Settings under the switcher in This Mac's sidebar",
  async (account) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const opened = await openThisMac(account, address);
    await opened.shownAt(address);
    const { switcher, home, settings } = thisMacSidebar();

    await expect.element(home).toBeVisible();
    await expect.element(settings).toBeVisible();
    await expect
      .poll(() => inReadingOrder(switcher.element(), home.element(), settings.element()))
      .toBe(true);
  },
);

test.each(['signed in', 'signed out'] as const)(
  "%s, Home takes the window from a brain to This Mac's Home and is marked current only there",
  async (account) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const opened = await openThisMac(account, address);
    await opened.shownAt(address);
    const { home } = thisMacSidebar();
    await expect.element(home).toBeVisible();
    await expect.element(home).not.toHaveAttribute('aria-current');

    await userEvent.click(home);

    await opened.shownAt('/this-device/');
    await expect.element(home).toHaveAttribute('aria-current', 'page');
  },
);

test('the signed-out Home sidebar places Settings above Brains', async () => {
  const opened = await openSignedOutDesktop('/this-device/');
  await opened.shownAt('/this-device/');
  const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
  const brains = await sidebar.findByText('Brains', { exact: true });
  const settings = await sidebar.findByRole('link', { name: 'Settings', exact: true });

  expect(brains).toBeVisible();
  expect(settings).toBeVisible();
  expect(settings.getBoundingClientRect().bottom).toBeLessThan(brains.getBoundingClientRect().top);
});

test.each(['signed in', 'signed out'] as const)(
  "%s, Settings in This Mac's sidebar opens this computer's first settings page and marks it current",
  async (account) => {
    const opened = await openThisMac(account, '/this-device/');
    await opened.shownAt('/this-device/');

    await userEvent.click(thisMacSidebar().settings);

    await opened.shownAt('/~/account/agent-connections');
    await expect
      .element(page.getByRole('heading', { name: 'Agent connections', level: 1 }))
      .toBeVisible();
    const agentConnections = page
      .getByRole('navigation', { name: 'Workspace' })
      .getByRole('link', { name: 'Agent connections' });
    await expect.element(agentConnections).toBeVisible();
    await expect.element(agentConnections).toHaveAttribute('aria-current', 'page');
  },
);

test.each(['/this-device/', '/~/account/background-process'])(
  '%s meets the docked sidebar and has equal outer margins when the sidebar becomes a drawer',
  async (address) => {
    const opened = await openThisMac('signed out', address);
    await opened.shownAt(address);
    const card = await screen.findByRole('main');
    const sidebar = screen.getByRole('navigation', { name: 'Workspace' });
    const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
    const initiallyOpen = toggle.element().getAttribute('aria-expanded') === 'true';
    onTestFinished(() => setShellSidebarSavedOpen(initiallyOpen));
    act(() => setShellSidebarSavedOpen(true));
    const expectDocked = (width: number) =>
      expect
        .poll(() => {
          const dock = sidebar.getBoundingClientRect();
          return [dock.width, card.getBoundingClientRect().left - dock.right];
        })
        .toEqual([width, 0]);
    await expectDocked(240);
    await toggle.click();
    await expectDocked(48);

    await page.viewport(390, 800);
    await expect
      .poll(() => {
        const { left, right } = card.getBoundingClientRect();
        return left > 0 && left === innerWidth - right;
      })
      .toBe(true);
  },
);

test('Back to app returns the signed-out window to This Mac Home', async () => {
  const opened = await openSignedOutDesktop('/~/account');
  await opened.shownAt('/~/account');
  const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
  await userEvent.click(await sidebar.findByRole('link', { name: 'Back to app' }));

  const recentBrains = within(await screen.findByRole('region', { name: 'Jump back in' }));
  expect(await recentBrains.findByText('Atlas', { exact: true })).toBeVisible();
});

const SETTINGS_ENTRIES = [
  {
    entry: "This Mac's sidebar row",
    openMenu: () => userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' }),
  },
  {
    entry: "This Mac Home's card",
    openMenu: async () =>
      userEvent.click(await screen.findByRole('button', { name: 'More actions for Atlas' })),
  },
];

test.each(SETTINGS_ENTRIES)(
  "Settings on a brain's menu in $entry takes the desktop window to that brain's settings landing",
  async ({ openMenu }) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: { open: () => new Promise(() => {}) },
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_out',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
        }));
        endpoint.answerLocal('brains.list', () => ({
          items: [localBrain(BRAIN_ID, 'Atlas')],
          nextCursor: null,
        }));
      },
    });
    await window.shownAt('/this-device/');
    await openMenu();
    const menu = await screen.findByRole('menu');

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Settings' }));

    await window.shownAt(`/this-device/${BRAIN_ID}/`);
    expect(window.router.state.location.searchStr).toBe('?settings=preferences');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(window.bridge.requests.open.map(({ brainId }) => brainId)).toEqual([BRAIN_ID]);
  },
);

test.each(['pointer', 'keyboard'])(
  'Settings keeps an unsaved local brain open on %s activation',
  async (activation) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
    serveBrainToThePage(brain);
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: address,
      answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
      prepare: (endpoint) => signedOutThisComputer(endpoint, brain),
    });
    await opened.shownAt(address);
    await expect.poll(() => getBrainScope().brainPath).toBe(address.slice(0, -1));
    const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
    const settings = await sidebar.findByRole('link', { name: 'Settings', exact: true });
    onTestFinished(
      registerBrainSessionRecovery({
        save: vi.fn().mockRejectedValueOnce(new Error('device full')),
        resume: () => {},
      }),
    );

    if (activation === 'keyboard') {
      settings.focus();
      await userEvent.keyboard('{Enter}');
    } else {
      await userEvent.click(settings);
    }

    expect(await screen.findByText(/Your edits could not be saved on this device/)).toBeVisible();
    expect(opened.router.state.location.pathname).toBe(address);
  },
);

const MISSING_FOLDER = '/private/tmp/atlas-gone';

test.each(SETTINGS_ENTRIES)(
  "Delete brain on a missing-folder brain's menu in $entry deletes it without leaving the brain listed",
  async ({ openMenu }) => {
    let listed = true;
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: {
        open: () => ({
          kind: 'failed',
          failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
        }),
        deleteBrain: () => {
          listed = false;
          return { kind: 'deleted', folder: { path: MISSING_FOLDER, outcome: 'already_gone' } };
        },
      },
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_out',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
        }));
        endpoint.answerLocal('brains.list', () => ({
          items: listed
            ? [
                localBrain(BRAIN_ID, 'Atlas', {
                  folder: MISSING_FOLDER,
                  availability: { kind: 'unavailable', reason: 'folder-missing' },
                }),
              ]
            : [],
          nextCursor: null,
        }));
      },
    });
    await window.shownAt('/this-device/');
    await openMenu();
    const menu = await screen.findByRole('menu');

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

    const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
    await expect.element(dialog.getByText(/connect the drive first/)).toBeVisible();
    await window.shownAt(`/this-device/${BRAIN_ID}/`);
    await expect.poll(() => window.router.state.location.hash).toBe('');
    await dialog.getByRole('textbox').fill('Atlas');
    await dialog.getByRole('button', { name: 'Delete brain' }).click();

    await window.shownAt('/this-device/');
    await expect.element(page.getByText('Atlas deleted')).toBeVisible();
    expect(window.bridge.requests.deleteBrain).toEqual([
      { brainId: BRAIN_ID, moveFolderToTrash: false },
    ]);
    await expect.element(sidebarBrainRowLocator('Atlas')).not.toBeInTheDocument();
  },
);

test('Delete brain on the sidebar row of the missing-folder brain the window already shows opens its confirmation', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(BRAIN_ID, 'Atlas', {
            folder: MISSING_FOLDER,
            availability: { kind: 'unavailable', reason: 'folder-missing' },
          }),
        ],
        nextCursor: null,
      }));
    },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  expect(await screen.findByRole('button', { name: 'Delete brain' })).toBeVisible();
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  if (toggle.element().getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);

  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await expect.element(dialog.getByText(/connect the drive first/)).toBeVisible();
  await expect.poll(() => window.router.state.location.hash).toBe('');
});

function missingAtlasList(endpoint: LocalEndpointStandIn) {
  endpoint.answerLocal('brains.list', () => ({
    items: [
      localBrain(BRAIN_ID, 'Atlas', {
        folder: MISSING_FOLDER,
        availability: { kind: 'unavailable', reason: 'folder-missing' },
      }),
    ],
    nextCursor: null,
  }));
}

test('Cancel on the delete confirmation from the menu leaves focus on the page Delete brain button', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      missingAtlasList(endpoint);
    },
  });
  await window.shownAt('/this-device/');
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await expect.element(dialog).toBeVisible();

  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await expect.element(dialog).not.toBeInTheDocument();
  const pageDelete = await screen.findByRole('button', { name: 'Delete brain' });
  await waitFor(() => expect(document.activeElement).toBe(pageDelete));
  expect(window.bridge.requests.deleteBrain).toEqual([]);
});

test('Delete brain on a Not-found row whose brain opens after all shows the brain and no confirmation', async () => {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      missingAtlasList(endpoint);
    },
  });
  await window.shownAt('/this-device/');
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');

  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect.poll(() => getBrainScope().brainPath).toBe(`/this-device/${BRAIN_ID}`);
  await expect.poll(() => window.router.state.location.hash).toBe('');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(window.bridge.requests.deleteBrain).toEqual([]);
});
