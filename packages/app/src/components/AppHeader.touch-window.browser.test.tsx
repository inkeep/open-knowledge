import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { openBrainSettingsSection } from '@/cloud-web/brain-settings-navigation';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { ShellSearchPalette } from '@/cloud-web/ShellSearchPalette';
import { ACME, handbook } from '@/cloud-web/settings-search.test-helper';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { recordCloseWatchers } from '@/components/ui/close-watcher.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { themeColorTransitionsActive } from '@/lib/theme-color-transitions';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

const settings = vi.hoisted(() => ({ waiting: null as Promise<void> | null }));
vi.mock('@/cloud-web/SettingsPages', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/cloud-web/SettingsPages')>();
  return {
    ...original,
    CloudBrainSettingsDialog(props: Parameters<typeof original.CloudBrainSettingsDialog>[0]) {
      if (settings.waiting !== null) throw settings.waiting;
      return <original.CloudBrainSettingsDialog {...props} />;
    },
  };
});

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await commands.parkPointerOutsideViewport();
});

async function enableTouch() {
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse) and (hover: none)').matches).toBe(true);
}

async function darkHeader() {
  document.documentElement.classList.add('dark');
  onTestFinished(() => document.documentElement.classList.remove('dark'));
  await expect.poll(() => themeColorTransitionsActive()).toBe(false);
  const { getByText } = renderWithI18n(
    <div data-app-header="">
      <Button variant="ghost" data-state="open">
        Open menu
      </Button>
      <Button variant="ghost" aria-expanded="true">
        Expanded menu
      </Button>
      <Button variant="ghost">Plain button</Button>
      <span className="bg-primary/10">Pressed tint</span>
    </div>,
  );
  const tint = getComputedStyle(getByText('Pressed tint')).backgroundColor;
  const openMenu = getByText('Open menu');
  const expandedMenu = getByText('Expanded menu');
  const fill = getComputedStyle(expandedMenu).backgroundColor;
  expect(fill).not.toBe('rgba(0, 0, 0, 0)');
  expect(getComputedStyle(openMenu).backgroundColor).toBe(fill);
  expect(tint).not.toBe(fill);
  return { tint, fill, plainButton: getByText('Plain button') };
}

test('a tap leaves the dark phone Agents button with its pressed tint even while hover sticks', async () => {
  await enableTouch();
  await openPaneWindow();
  await page.viewport(390, 844);
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).toHaveTextContent('');
  const { tint, fill } = await darkHeader();
  await tapElementCenter(agents.element());
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  expect(agents.element().matches(':hover')).toBe(true);
  await expect.poll(() => getComputedStyle(agents.element()).backgroundColor).toBe(tint);
  expect(getComputedStyle(agents.element()).backgroundColor).not.toBe(fill);
});

test('Back from Agents on a phone reveals the same editor and releases Back to the browser', async () => {
  const closeRequests = recordCloseWatchers();
  await enableTouch();
  await openPaneWindow();
  await openPaneDocument();
  await page.viewport(390, 844);
  const editor = paneUnit('editor');
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveTextContent('');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await tapElementCenter(agents.element());
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  expect(paneUnit('editor')).toBe(editor);
  await expect.element(editor).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(0);
});

async function openCloudPhone(path: string) {
  resetPageAccountForTests();
  onTestFinished(resetPageAccountForTests);
  const closeRequests = recordCloseWatchers();
  await enableTouch();
  await page.viewport(390, 844);
  onTestFinished(cleanupCloudWeb);
  const { router, fake, shownAt } = renderCloudWebAt(path, {
    workspaces: [ACME],
    brains: [handbook('owner')],
  });
  await shownAt(new URL(path, location.href).pathname);
  return { router, fake, closeRequests };
}

async function openPhoneAgents(path: string) {
  const { router, fake, closeRequests } = await openCloudPhone(path);
  const agents = page.getByRole('button', { name: 'Agents', exact: true });
  await expect.element(agents).toBeVisible();
  await tapElementCenter(agents.element());
  const panel = page.getByRole('region', { name: 'Agent panel' });
  await expect.element(panel).toBeVisible();
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  return { router, fake, closeRequests, panel, agents };
}

test('Back dismisses the phone Agents panel on Home without leaving Home', async () => {
  const { closeRequests, panel } = await openPhoneAgents('/acme');
  await page.viewport(900, 844);
  await expect.poll(closeRequests.liveWatchers).toBe(0);
  await page.viewport(390, 844);
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(page.getByRole('main')).toHaveFocus();
  expect(closeRequests.liveWatchers()).toBe(0);
});

function holdSettings() {
  const loading = Promise.withResolvers<void>();
  settings.waiting = loading.promise;
  const finish = () => {
    settings.waiting = null;
    loading.resolve();
  };
  onTestFinished(finish);
  return finish;
}

test('Back dismisses a still-loading settings deep link without an Agents pane', async () => {
  const finish = holdSettings();
  const path = '/acme/handbook/';
  const { router, closeRequests } = await openCloudPhone(`${path}?settings=general`);
  await expect.element(page.getByTestId('lazy-surface-loading')).toBeVisible();
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.poll(() => router.state.location.href).toBe(path);
  finish();
  await expect.element(paneUnit('editor')).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(0);
});

test('Back can close Agents while the previous Back is still leaving pending settings', async () => {
  const { router, closeRequests, agents } = await openPhoneAgents('/acme/handbook/');
  const finish = holdSettings();
  await openBrainSettingsSection(router, 'trash');
  await expect.element(page.getByTestId('lazy-surface-loading')).toBeVisible();
  const back = vi.spyOn(router.history, 'back').mockImplementation(() => {});
  onTestFinished(() => back.mockRestore());
  await closeRequests.sendBackGesture();
  expect(back).toHaveBeenCalledTimes(1);
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  expect(closeRequests.liveWatchers()).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  expect(back).toHaveBeenCalledTimes(1);
  back.mockRestore();
  router.history.back();
  finish();
});

test('Back cancels still-loading brain settings without dismissing Agents underneath', async () => {
  const path = '/acme/handbook/';
  const { router, closeRequests, agents } = await openPhoneAgents(path);
  const finish = holdSettings();
  await openBrainSettingsSection(router, 'trash');
  await expect.element(page.getByTestId('lazy-surface-loading')).toBeVisible();
  await closeRequests.sendBackGesture();
  await expect.poll(() => router.state.location.href).toBe(path);
  finish();
  await expect.element(page.getByTestId('lazy-surface-loading')).not.toBeInTheDocument();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => paneUnit('editor').contains(document.activeElement)).toBe(true);
});

test('a second Back closes Agents during the exit of the dialog above it', async () => {
  const { closeRequests, panel } = await openPhoneAgents('/acme');
  const leaving = renderWithI18n(
    <Dialog defaultOpen onOpenChange={(_, details) => details.preventUnmountOnClose()}>
      <DialogContent>
        <DialogTitle>Leaving</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  const dialog = page.getByRole('dialog', { name: 'Leaving' });
  await expect.element(dialog).toBeVisible();
  const popup = dialog.element();
  await closeRequests.sendBackGesture();
  await expect.element(popup).toHaveAttribute('data-closed');
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(panel).not.toBeInTheDocument();
  expect(popup.isConnected).toBe(true);
  expect(closeRequests.liveWatchers()).toBe(0);
  leaving.unmount();
  await expect.element(page.getByRole('main')).toHaveFocus();
});

test('Back closes a menu before the covered Agents pane', async () => {
  const { closeRequests, panel } = await openPhoneAgents('/acme');
  renderWithI18n(
    <DropdownMenu>
      <DropdownMenuTrigger>More actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Copy</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await userEvent.click(page.getByRole('button', { name: 'More actions', exact: true }));
  await expect.element(page.getByRole('menuitem', { name: 'Copy' })).toBeVisible();
  await closeRequests.sendBackGesture();
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  await expect.element(panel).toBeVisible();
  await closeRequests.sendBackGesture();
  await expect.element(panel).not.toBeInTheDocument();
});

test('rotation behind a dialog that refused Back does not arm it again', async () => {
  const { closeRequests } = await openPhoneAgents('/acme');
  const home = document.querySelector('main');
  expect(home?.closest('[inert]')).toBeTruthy();
  renderWithI18n(
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent>
        <DialogTitle>Busy</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  const busy = page.getByRole('dialog', { name: 'Busy' });
  await expect.element(busy).not.toHaveAttribute('data-starting-style');
  await closeRequests.sendBackGesture();
  expect(closeRequests.liveWatchers()).toBe(0);
  await page.viewport(900, 844);
  await expect.poll(() => home?.closest('[inert]')).toBeNull();
  await settleAnimations();
  await expect.element(busy).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(0);
});

test('Back closes brain settings before a slow account refresh, then Agents, one gesture each', async () => {
  const path = '/acme/handbook/';
  const { router, fake, closeRequests, agents } = await openPhoneAgents(path);
  await openBrainSettingsSection(router, 'general');
  const dialog = page.getByRole('dialog', { name: 'General' });
  await expect.element(dialog).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(1);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_000);
  const account = fake.hold('me.get');
  onTestFinished(() => {
    clock.mockRestore();
    account.release();
  });
  await closeRequests.sendBackGesture();
  await account.reached;
  await expect.element(dialog).not.toBeInTheDocument();
  expect(router.state.location.href).toBe(path);
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(closeRequests.liveWatchers).toBe(1);
  await closeRequests.sendBackGesture();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('editor')).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(0);
  account.release();
  await expect.poll(() => router.state.status).toBe('idle');
});

test('a tap leaves an unpressed dark header button without the hover fill while hover sticks', async () => {
  await enableTouch();
  const { fill, plainButton } = await darkHeader();
  await tapElementCenter(plainButton);
  expect(plainButton.matches(':hover')).toBe(true);
  await settleAnimations();
  expect(getComputedStyle(plainButton).backgroundColor).not.toBe(fill);
});

test('brain and Home search show the label and adapt the shortcut to touch alone', async () => {
  await enableTouch();
  await openPaneWindow({ viewport: { width: 820, height: 1180 } });
  const brain = page.getByRole('banner').getByRole('button', { name: /^Search / });
  const home = renderWithI18n(<ShellSearchPalette />);
  const shell = page
    .elementLocator(home.container)
    .getByRole('button', { name: 'Search', exact: true });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(matchMedia('(any-pointer: fine)').matches).toBe(false);
  for (const search of [brain, shell]) {
    await expect.element(search).toBeVisible();
    expect(search.element().innerText).toMatch(/^Search/);
    expect(search.element().getAttribute('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+K$/);
    const keycap = search.getByText(/^(Ctrl|⌘) K$/);
    expect(keycap.query()?.checkVisibility() ?? false).toBe(false);
  }
});

test('keyboard focus on the phone search icon shows its shortcut in the tooltip', async () => {
  await enableTouch();
  await page.viewport(390, 844);
  renderWithI18n(
    <TooltipProvider>
      <a href="#before">Before</a>
      <ShellSearchPalette />
    </TooltipProvider>,
  );
  const search = page.getByRole('button', { name: 'Search', exact: true });
  await expect.element(search).toHaveTextContent('');
  expect(search.element().getAttribute('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+K$/);
  page.getByRole('link', { name: 'Before' }).element().focus();
  await userEvent.tab();
  await expect.element(search).toHaveFocus();
  const tooltip = page.getByRole('tooltip', { name: /^Search/ });
  await expect.element(tooltip.getByText(/^(Ctrl|⌘) K$/)).toBeVisible();
});

test('focus stays on Agents as the phone rotates to the wide layout and back', async () => {
  await enableTouch();
  await openPaneWindow();
  await openPaneDocument();
  await page.viewport(390, 844);
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveTextContent('');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('editor')).toBeVisible();
  agents.element().focus();
  await expect.element(agents).toHaveFocus();

  await page.viewport(900, 844);
  await expect.element(agents).toHaveTextContent('Agents');
  expect(agents.element()).toHaveFocus();
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  expect(agents.element()).toHaveFocus();
});

test('opening Agents by keyboard after rotating back to the page moves focus inside the pane', async () => {
  await enableTouch();
  await LazySessionsHost.preload();
  await openPaneWindow();
  await openPaneDocument();
  const agents = paneButton('Agents');
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  await expect.element(paneUnit('editor')).toBeVisible();
  await page.viewport(900, 844);
  await expect.element(agents).toHaveTextContent('Agents');
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  agents.element().focus();
  await expect.element(agents).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('region', { name: 'Agent panel' })).toBeVisible();
  await expect.poll(() => paneUnit('agents').contains(document.activeElement)).toBe(true);
});
