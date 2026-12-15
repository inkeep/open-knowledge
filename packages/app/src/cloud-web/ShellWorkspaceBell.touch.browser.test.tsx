import { APP_HEADER_HEIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, within } from '@testing-library/react';
import type { CSSProperties } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  installNotificationsApi,
  unreadNotifications,
} from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellTopBar, type ShellTopBarSlotSetters } from './ShellTopBar';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const ROADMAP = {
  brainId: '7b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};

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

const SHELL_STYLE = { '--ok-app-header-height': APP_HEADER_HEIGHT } as CSSProperties;

let installed: SettingsApiFake | undefined;

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function renderTopBarWithUnread(count: number) {
  const api = installNotificationsApi();
  api.items = unreadNotifications(count, {
    workspaceId: ACME.workspaceId,
    brainId: ROADMAP.brainId,
  });
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP] });
  const root = createRootRoute({ component: Outlet });
  const topBar = () => (
    <ShellSidebarProvider className="flex-col" style={SHELL_STYLE}>
      <ShellTopBar slotSetters={NO_SLOTS} brainInert={false} actionsClaimed={false} />
    </ShellSidebarProvider>
  );
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: topBar }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

test.each([
  { count: 2, label: 'Inbox (2 unread)' },
  { count: 12, label: 'Inbox (12 unread)' },
])(
  'on a touch screen the top bar keeps a $count unread badge on its bell and inside the header',
  async ({ count, label }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
    });
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    expect(matchMedia('(pointer: coarse)').matches).toBe(true);
    renderTopBarWithUnread(count);
    const bell = await screen.findByRole('button', { name: label });
    const header = screen.getByRole('banner', { name: 'Application' });
    const bellBox = bell.getBoundingClientRect();
    const headerBox = header.getBoundingClientRect();
    const badgeBox = within(bell).getByTestId('notification-count-badge').getBoundingClientRect();
    expect(bellBox.height).toBe(40);
    expect(headerBox.width).toBe(window.innerWidth);
    expect(badgeBox.top).toBeGreaterThanOrEqual(headerBox.top);
    expect(badgeBox.bottom).toBeLessThanOrEqual(headerBox.bottom);
    expect(badgeBox.top).toBeGreaterThanOrEqual(bellBox.top);
    expect(badgeBox.bottom).toBeLessThanOrEqual(bellBox.bottom);
    expect(badgeBox.left).toBeGreaterThanOrEqual(bellBox.left);
    expect(badgeBox.right).toBeLessThanOrEqual(bellBox.right);
  },
);
