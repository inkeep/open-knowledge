import { APP_HEADER_HEIGHT_PX } from '@inkeep/openknowledge-core/constants/chrome';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { parkPointerInCorner } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { ShellTopBar, type ShellTopBarSlotSetters } from './ShellTopBar';

const TOP_BAR_LEADING_PADDING_PX = 10;

let stylesheet: HTMLStyleElement;
beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});
afterAll(() => stylesheet.remove());

afterEach(() => {
  cleanup();
  queryClient.clear();
  document.documentElement.classList.remove('electron-mode', 'electron-platform-darwin');
});

function signedOutThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
}

async function openMacMainWindow(): Promise<HTMLElement> {
  await parkPointerInCorner(userEvent);
  document.documentElement.classList.add('electron-mode', 'electron-platform-darwin');
  await openDesktopWindow({ windowKind: 'main', prepare: signedOutThisComputer });
  return screen.findByRole('banner', { name: 'Application' });
}

function windowRegion(element: Element): string {
  return getComputedStyle(element).getPropertyValue('-webkit-app-region');
}

function controlsIn(bar: HTMLElement): Element[] {
  return [...bar.querySelectorAll('button, a')];
}

test("a desktop window's top bar moves the window from its empty areas and leaves every control clickable", async () => {
  const bar = await openMacMainWindow();

  expect(windowRegion(bar)).toBe('drag');
  expect(controlsIn(bar).length).toBeGreaterThan(0);
  for (const control of controlsIn(bar)) expect(windowRegion(control)).toBe('no-drag');
});

test("on macOS the top bar's first control starts after the window buttons' reserve", async () => {
  const bar = await openMacMainWindow();

  const reserve = getComputedStyle(document.documentElement).getPropertyValue(
    '--ok-titlebar-reserve-left',
  );
  const [firstControl] = controlsIn(bar);
  if (firstControl === undefined) throw new Error('the top bar has no control');
  expect(firstControl.getBoundingClientRect().left - bar.getBoundingClientRect().left).toBeCloseTo(
    Number.parseFloat(reserve) + TOP_BAR_LEADING_PADDING_PX,
    0,
  );
});

test('in a window narrower than 48rem the sidebar drawer opens below the top bar, with a window drag band only while it is open', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(720, 600);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  const bar = await openMacMainWindow();
  const trigger = within(bar).getByRole('button', { name: 'Workspace sidebar' });
  expect(screen.queryByTestId('shell-sidebar-drag-strip')).toBeNull();

  await userEvent.click(trigger);
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));
  expect(drawer.getBoundingClientRect().top).toBe(bar.getBoundingClientRect().bottom);
  expect(screen.getByTestId('shell-sidebar-drag-strip')).toBeTruthy();

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Workspace' })).toBeNull());
  expect(screen.queryByTestId('shell-sidebar-drag-strip')).toBeNull();
});

test("on macOS the setup back action lines up with the window buttons the way the top bar's first control does", async () => {
  document.documentElement.classList.add('electron-mode', 'electron-platform-darwin');
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/setup',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () =>
        Response.json({ items: [{ id: 'ws_acme', alias: 'acme' }], nextCursor: null }),
      );
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.settings.get', () => ({ settings: {}, savedThemesInUse: [] }));
    },
  });

  const back = await screen.findByRole('button', { name: 'Back to app' });
  const reserve = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--ok-titlebar-reserve-left'),
  );
  expect(reserve).toBeGreaterThan(0);
  const box = back.getBoundingClientRect();
  expect(box.left).toBeCloseTo(reserve + TOP_BAR_LEADING_PADDING_PX, 0);
  expect(box.top + box.height / 2).toBeCloseTo(APP_HEADER_HEIGHT_PX / 2, 0);
});

test('in a right-to-left window on Windows, the setup back action keeps clear of the window controls on the right', async () => {
  const root = document.documentElement;
  root.classList.add('electron-mode', 'electron-platform-win32');
  root.style.setProperty('--ok-titlebar-reserve-right', '138px');
  onTestFinished(() => {
    root.classList.remove('electron-platform-win32');
    root.style.removeProperty('--ok-titlebar-reserve-right');
    root.removeAttribute('dir');
  });
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/setup',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () =>
        Response.json({ items: [{ id: 'ws_acme', alias: 'acme' }], nextCursor: null }),
      );
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.settings.get', () => ({ settings: {}, savedThemesInUse: [] }));
    },
  });

  const back = await screen.findByRole('button', { name: 'Back to app' });
  root.dir = 'rtl';
  expect(getComputedStyle(back).direction).toBe('rtl');
  expect(window.innerWidth - back.getBoundingClientRect().right).toBeCloseTo(
    138 + TOP_BAR_LEADING_PADDING_PX,
    0,
  );
});

const NO_SLOTS: ShellTopBarSlotSetters = {
  header: () => undefined,
  leading: () => undefined,
  leadingSlot: () => undefined,
  centre: () => undefined,
  centreSlot: () => undefined,
  trailing: () => undefined,
  trailingSlot: () => undefined,
  paneSlot: () => undefined,
};

test('in a browser the top bar takes no window region', async () => {
  const root = createRootRoute({
    component: () => (
      <ShellSidebarProvider>
        <ShellTopBar slotSetters={NO_SLOTS} brainInert={false} actionsClaimed={false} />
      </ShellSidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );

  const bar = await screen.findByRole('banner', { name: 'Application' });
  expect(windowRegion(bar)).not.toBe('drag');
  for (const control of controlsIn(bar)) expect(windowRegion(control)).not.toBe('no-drag');
});
