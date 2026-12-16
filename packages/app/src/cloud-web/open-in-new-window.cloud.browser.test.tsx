import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { clients } from '@/lib/data/clients/installed-clients';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { watchNewWindowGestures } from './new-window-gesture';
import {
  sidebarBrainMenuButton,
  sidebarBrainMenuSlot,
  sidebarBrainRow,
  sidebarBrainRowLocator,
} from './shell-brain-tree.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const WIKI_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const WIKI = {
  brainId: WIKI_ID,
  workspaceId: ACME.workspaceId,
  name: 'Wiki',
  alias: 'wiki',
  audience: 'team' as const,
  lastOpenedAt: '2026-11-17T10:00:00.000Z',
};

afterEach(cleanupCloudWeb);

const ROADMAP = {
  brainId: '9b2f6c1e-5d4a-4e3b-8c7d-1a2b3c4d5e6f',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
  status: 'pending' as const,
};

const OLD_WIKI = {
  brainId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
  workspaceId: ACME.workspaceId,
  name: 'Old wiki',
  alias: 'old-wiki',
  status: 'suspended' as const,
};

async function acmeHome({
  desktop,
  brains = [WIKI],
}: {
  readonly desktop: boolean;
  readonly brains?: readonly SettingsApiBrainSeed[];
}) {
  const bridge = desktop
    ? installDesktopBridgeStandIn({
        windowKind: 'main',
        otherMembers: {
          signalThemeApplied: () => {},
          editor: { notifyViewMenuStateChanged: () => {} },
        },
      })
    : null;
  if (desktop) onTestFinished(watchNewWindowGestures(document));
  const shell = renderCloudWebAt(
    '/acme',
    { workspaces: [ACME], brains },
    undefined,
    undefined,
    desktop ? { windowKind: 'main' } : {},
  );
  await shell.shownAt('/acme');
  await waitFor(() => sidebarBrainRow('Wiki'));
  return { ...shell, bridge };
}

function wikiInNewWindow() {
  return brainInNewWindow(WIKI_ID);
}

function brainInNewWindow(brainId: string) {
  return { brain: { host: 'cloud', server: clients().cloudServer, brainId } };
}

async function pickOnlyOpenInNewWindow() {
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getAllByRole('menuitem')).toHaveLength(1);
  await userEvent.click(menu.getByRole('menuitem', { name: 'Open in New Window' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
}

test("Open in New Window comes last in a Cloud sidebar row's menu, by right-click and by the row button, and asks for a new window at that brain", async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true });
  const menuItems = ['Settings', 'Manage access', 'Open in New Window'];

  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'right' });
  let menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(menuItems);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in New Window' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

  await userEvent.hover(sidebarBrainRowLocator('Wiki'));
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(menuItems);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in New Window' }));

  await waitFor(() =>
    expect(bridge?.requests.openWindow).toEqual([wikiInNewWindow(), wikiInNewWindow()]),
  );
  await shownAt('/acme');
});

test('Cmd+click and a middle click on a Cloud sidebar row open that brain in a new window, and this window stays where it is', async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true });

  await userEvent.click(sidebarBrainRowLocator('Wiki'), { modifiers: ['Meta'] });
  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'middle' });

  await waitFor(() =>
    expect(bridge?.requests.openWindow).toEqual([wikiInNewWindow(), wikiInNewWindow()]),
  );
  await shownAt('/acme');
});

test("a Cloud Home card's menu holds Open in New Window, reachable with the keyboard, and it asks for a new window at that brain", async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true });
  const trigger = await screen.findByRole('button', { name: 'More actions for Wiki' });

  trigger.focus();
  await userEvent.keyboard('{Enter}');
  const menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Open in New Window']);
  await userEvent.keyboard('{ArrowDown}');
  await userEvent.keyboard('{Enter}');

  await waitFor(() => expect(bridge?.requests.openWindow).toEqual([wikiInNewWindow()]));
  await shownAt('/acme');
});

test("Cmd+click and a middle click on a Cloud Home card's title open that brain in a new window, and this window stays where it is", async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true });
  const title = await within(screen.getByRole('main')).findByRole('link', { name: 'Wiki' });

  await userEvent.click(title, { modifiers: ['Meta'] });
  await userEvent.click(title, { button: 'middle' });

  await waitFor(() =>
    expect(bridge?.requests.openWindow).toEqual([wikiInNewWindow(), wikiInNewWindow()]),
  );
  await shownAt('/acme');
});

test.each(['sidebar row', 'Home card title'])(
  'Cmd+click and a middle click on the %s of a Cloud brain still setting up open it in a new window',
  async (surface) => {
    const { bridge, router, shownAt } = await acmeHome({
      desktop: true,
      brains: [WIKI, ROADMAP],
    });
    const target =
      surface === 'sidebar row'
        ? sidebarBrainRowLocator(ROADMAP.name)
        : await within(screen.getByRole('main')).findByRole('link', { name: ROADMAP.name });
    const request = brainInNewWindow(ROADMAP.brainId);

    await userEvent.click(target, { modifiers: ['Meta'] });
    await waitFor(() => expect(bridge?.requests.openWindow).toEqual([request]));
    expect(router.history.location.pathname).toBe('/acme');

    await userEvent.click(target, { button: 'middle' });
    await waitFor(() => expect(bridge?.requests.openWindow).toEqual([request, request]));
    expect(router.history.location.pathname).toBe('/acme');

    await userEvent.click(target);
    await shownAt('/acme/roadmap/');
    expect(await screen.findByRole('heading', { name: 'Setting up Roadmap' })).toBeTruthy();
    expect(bridge?.requests.openWindow).toEqual([request, request]);
  },
);

test('the sidebar menu for a Cloud brain still setting up offers only Open in New Window from either trigger', async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true, brains: [WIKI, ROADMAP] });
  const row = sidebarBrainRowLocator(ROADMAP.name);
  const request = brainInNewWindow(ROADMAP.brainId);

  await userEvent.click(row, { button: 'right' });
  await pickOnlyOpenInNewWindow();
  expect(bridge?.requests.openWindow).toEqual([request]);

  await userEvent.hover(row);
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  await pickOnlyOpenInNewWindow();
  expect(bridge?.requests.openWindow).toEqual([request, request]);
  await shownAt('/acme');
});

test('the Home card of a Cloud brain still setting up offers Open in New Window', async () => {
  const { bridge, shownAt } = await acmeHome({ desktop: true, brains: [WIKI, ROADMAP] });
  const trigger = await screen.findByRole('button', { name: `More actions for ${ROADMAP.name}` });

  trigger.focus();
  await userEvent.keyboard('{Enter}');
  await pickOnlyOpenInNewWindow();

  expect(bridge?.requests.openWindow).toEqual([brainInNewWindow(ROADMAP.brainId)]);
  await shownAt('/acme');
});

test('on the web a Cloud row offers no Open in New Window, its card has no menu, and Cmd+click on the row opens a browser tab', async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => opened.mockRestore());
  await acmeHome({ desktop: false });

  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  expect(within(menu).queryByRole('menuitem', { name: 'Open in New Window' })).toBeNull();
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('button', { name: 'More actions for Wiki' })).toBeNull();
  await userEvent.click(sidebarBrainRowLocator('Wiki'), { modifiers: ['Meta'] });

  expect(opened).toHaveBeenCalledWith('/acme/wiki/', '_blank', 'noopener');
});

test("on the web Open in new tab comes last in a Cloud sidebar row's menu, by right-click and by the row button, and opens that brain in a browser tab", async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => opened.mockRestore());
  const { shownAt } = await acmeHome({ desktop: false });
  const menuItems = ['Settings', 'Manage access', 'Open in new tab'];

  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'right' });
  let menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(menuItems);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in new tab' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

  await userEvent.hover(sidebarBrainRowLocator('Wiki'));
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(menuItems);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in new tab' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

  expect(opened.mock.calls).toEqual([
    ['/acme/wiki/', '_blank', 'noopener'],
    ['/acme/wiki/', '_blank', 'noopener'],
  ]);
  await shownAt('/acme');
});

test('on the web the sidebar menu for a Cloud brain still setting up offers only Open in new tab', async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => opened.mockRestore());
  const { shownAt } = await acmeHome({ desktop: false, brains: [WIKI, ROADMAP] });
  await waitFor(() => sidebarBrainRow(ROADMAP.name));

  await userEvent.click(sidebarBrainRowLocator(ROADMAP.name), { button: 'right' });
  const menu = within(await screen.findByRole('menu'));
  expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    'Open in new tab',
  ]);
  await userEvent.click(menu.getByRole('menuitem', { name: 'Open in new tab' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

  expect(opened.mock.calls).toEqual([['/acme/roadmap/', '_blank', 'noopener']]);
  await shownAt('/acme');
});

test('on the web a Cloud brain that cannot open has no row menu, while a ready row has one', async () => {
  await acmeHome({ desktop: false, brains: [WIKI, OLD_WIKI] });
  await waitFor(() => sidebarBrainRow(OLD_WIKI.name));

  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'right' });
  expect(await screen.findByRole('menu')).toBeTruthy();
  expect(sidebarBrainMenuSlot()?.childElementCount).toBeGreaterThan(0);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('menu')).toBeNull();
    expect(sidebarBrainMenuSlot()).toBeNull();
  });

  await userEvent.click(sidebarBrainRowLocator(OLD_WIKI.name), { button: 'right', force: true });
  const slot = await waitFor(() => {
    const opened = sidebarBrainMenuSlot();
    if (opened === null) throw new Error('the tree opened no menu for the row');
    return opened;
  });
  expect(slot.childElementCount).toBe(0);
  expect(screen.queryByRole('menu')).toBeNull();
});
