import { act, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { recordCloseWatchers } from '@/components/ui/close-watcher.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import {
  sidebarBrainMenuButton,
  sidebarBrainNames,
  sidebarBrainRow,
} from './shell-brain-tree.test-helper';
import {
  ACME,
  closeShell,
  LAUNCH,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';

const ARCHIVE: SettingsApiBrainSeed = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c64',
  workspaceId: ACME.workspaceId,
  name: 'Archive',
  alias: 'archive',
  status: 'suspended',
};

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
});

afterEach(async () => {
  await closeShell();
  act(() => switchBrainScope(getBrainScope()));
});

function trigger(): HTMLElement {
  return screen.getByRole('button', { name: 'Workspace sidebar', hidden: true });
}

function contentStart(): number {
  const content = document.querySelector<HTMLElement>('[data-slot="shell-content"]');
  if (content === null) throw new Error('The shell rendered no content area.');
  return content.getBoundingClientRect().left;
}

async function showAtPhoneWidth(): Promise<void> {
  await page.viewport(390, 844);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
}

async function openDrawer(): Promise<HTMLElement> {
  await userEvent.click(trigger());
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));
  return drawer;
}

async function expectDrawerClosed(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Workspace' })).toBeNull());
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
}

test('on a phone-width screen the workspace sidebar takes no room until opened, then covers the page as a modal drawer', async () => {
  await showAtPhoneWidth();
  await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('dialog', { name: 'Workspace' })).toBeNull();
  expect(contentStart()).toBe(0);

  const drawer = await openDrawer();
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(contentStart()).toBe(0);
  expect(within(drawer).getByRole('link', { name: 'Settings' })).toBeTruthy();
  await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
  for (let step = 0; step < 12; step += 1) {
    await userEvent.keyboard('{Tab}');
    expect(drawer.contains(document.activeElement)).toBe(true);
  }

  const scrim = document.querySelector<HTMLElement>('[data-slot="shell-sidebar-scrim"]');
  if (scrim === null) throw new Error('The open drawer has no scrim.');
  await userEvent.click(scrim, { position: { x: 360, y: 400 } });
  await expectDrawerClosed();
  await waitFor(() => expect(document.activeElement).toBe(trigger()));

  await openDrawer();
  await userEvent.keyboard('{Escape}');
  await expectDrawerClosed();
  await waitFor(() => expect(document.activeElement).toBe(trigger()));

  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();
});

test('on a phone-width screen choosing a destination in the drawer closes it, the page already shown included', async () => {
  await showAtPhoneWidth();
  const { router } = await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await userEvent.click(within(await openDrawer()).getByRole('link', { name: 'Home' }));
  await expectDrawerClosed();
  expect(router.state.location.pathname).toBe('/acme');

  await userEvent.click(within(await openDrawer()).getByRole('link', { name: 'Settings' }));
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/acme\/~\/settings\//));
  await expectDrawerClosed();

  await act(() => router.navigate({ to: '/$workspace', params: { workspace: 'acme' } }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/acme'));
  await userEvent.click(
    within(await openDrawer()).getByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
  );
  await userEvent.click(await screen.findByRole('menuitem', { name: /Docs/ }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/docs'));
  await expectDrawerClosed();
});

test('on a phone-width screen a brain row menu in the drawer takes the first Escape, and the drawer the next', async () => {
  await showAtPhoneWidth();
  await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await openDrawer();
  const row = await waitFor(() => sidebarBrainRow(ROADMAP.name));
  await userEvent.hover(row);
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  await screen.findByRole('menu');

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(trigger().getAttribute('aria-expanded')).toBe('true');

  await userEvent.keyboard('{Escape}');
  await expectDrawerClosed();
});

test('on a phone-width screen choosing a brain row in the drawer closes it, the brain already shown included', async () => {
  await showAtPhoneWidth();
  const { router } = await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await openDrawer();
  await userEvent.click(await waitFor(() => sidebarBrainRow(ROADMAP.name)));
  await waitFor(() => expect(router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`));
  await expectDrawerClosed();

  await openDrawer();
  await userEvent.click(await waitFor(() => sidebarBrainRow(ROADMAP.name)));
  await expectDrawerClosed();
  expect(router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`);
});

test('on a phone-width screen choosing a brain row that cannot open leaves the drawer open on the page already shown', async () => {
  await showAtPhoneWidth();
  const { router } = await openShellAt('/acme', [ARCHIVE]);
  await screen.findByRole('heading', { level: 1 });

  await openDrawer();
  const archive = await waitFor(() => {
    const row = sidebarBrainRow(ARCHIVE.name);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    return row;
  });
  await userEvent.click(archive, { force: true });
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(router.state.location.pathname).toBe('/acme');

  await userEvent.click(sidebarBrainRow(ROADMAP.name));
  await expectDrawerClosed();
});

async function findBrainInDrawer(name: string): Promise<void> {
  const drawer = await openDrawer();
  await userEvent.hover(within(drawer).getByText('Brains', { exact: true }));
  await userEvent.click(within(drawer).getByRole('button', { name: 'Find a brain' }));
  await userEvent.keyboard(name);
  await waitFor(() => expect(sidebarBrainNames()).toEqual([name]));
}

test('on a phone-width screen choosing a brain with Enter in the drawer find field closes the drawer, the brain already shown included', async () => {
  await showAtPhoneWidth();
  const { router } = await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await findBrainInDrawer(ROADMAP.name);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`));
  await expectDrawerClosed();

  await findBrainInDrawer(ROADMAP.name);
  await userEvent.keyboard('{Enter}');
  await expectDrawerClosed();
  expect(router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`);
});

test('on a phone-width screen the drawer find field takes the first Escape, and the drawer the next', async () => {
  await showAtPhoneWidth();
  await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await findBrainInDrawer(ROADMAP.name);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(sidebarBrainNames()).toContain(LAUNCH.name));
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Find a brain' })),
  );

  await userEvent.keyboard('{Escape}');
  await expectDrawerClosed();
});

test('on a phone-width screen the drawer find field takes the first back gesture, and the drawer the next', async () => {
  await showAtPhoneWidth();
  const closeRequests = recordCloseWatchers();
  await openShellAt('/acme');
  await screen.findByRole('heading', { level: 1 });

  await findBrainInDrawer(ROADMAP.name);
  await closeRequests.sendBackGesture();
  await waitFor(() => expect(sidebarBrainNames()).toContain(LAUNCH.name));
  expect(trigger().getAttribute('aria-expanded')).toBe('true');

  await closeRequests.sendBackGesture();
  await expectDrawerClosed();
});

test('on a desktop-width screen the workspace sidebar keeps its place beside the page', async () => {
  await page.viewport(1280, 800);
  await openShellAt('/acme');
  const settings = await screen.findByRole('link', { name: 'Settings' });

  const sidebar = settings.closest<HTMLElement>('[data-slot="shell-sidebar"]');
  if (sidebar === null) throw new Error('Settings is not in the workspace sidebar.');
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByRole('dialog', { name: 'Workspace' })).toBeNull();
  expect(contentStart()).toBe(sidebar.getBoundingClientRect().right);
  expect(contentStart()).toBeGreaterThan(0);
});
