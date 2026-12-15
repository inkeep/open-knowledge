import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { screen, within } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import { endPageAccountSession, resetPageAccountForTests } from '@/lib/page-account';
import { Route as HotkeysRoute } from '@/routes/~/account_.hotkeys';
import type { ShellRouterContext } from './router-context';
import { ShellSettingsNav } from './ShellSettingsNav';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

function mount(host: 'signed-in desktop' | 'signed-out desktop' | 'web', entry = '/~/account') {
  resetPageAccountForTests();
  onTestFinished(resetPageAccountForTests);
  const desktop = host !== 'web';
  if (host === 'signed-out desktop') endPageAccountSession();
  if (desktop)
    vi.stubGlobal('okDesktop', {
      platform: 'darwin',
      config: { cloudServer: location.origin },
    });
  const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: () => (
      <ShellSidebarProvider>
        <ShellSidebar aria-label="Settings sidebar">
          <ShellSettingsNav
            view="account"
            workspaceAlias={null}
            brainAlias={null}
            returnPath={null}
          />
        </ShellSidebar>
        <Outlet />
      </ShellSidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/~/account',
        component: () => <h1>Appearance and editing</h1>,
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/~/account/hotkeys',
        component: HotkeysRoute.options.component,
      }),
    ]),
    context: desktop ? { windowKind: 'main' } : {},
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  mountSettingsSection(() => <RouterProvider router={router} />, {
    account: host === 'signed-out desktop' ? null : SETTINGS_API_ACCOUNT,
  });
  return router;
}

test.each(['signed-in desktop', 'signed-out desktop'] as const)(
  '%s opens Hotkeys with no brain open',
  async (host) => {
    const router = mount(host);
    const personal = within(await screen.findByRole('list', { name: 'You' }));
    if (host === 'signed-in desktop')
      expect(await personal.findByRole('link', { name: 'Profile' })).toBeVisible();
    else expect(personal.queryByRole('link', { name: 'Profile' })).toBeNull();
    await userEvent.click(personal.getByRole('link', { name: 'Hotkeys' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Hotkeys' })).toBeVisible();
    expect(router.state.location.pathname).toBe('/~/account/hotkeys');
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
    ).toEqual([
      'General',
      'Workspace',
      'Search',
      'Visual editor',
      'Source editor',
      'Navigation and suggestions',
    ]);
    expect(
      screen.getByRole('listitem', { name: 'Delete selected files or folders' }),
    ).toHaveAccessibleDescription('Open delete confirmation for the selected file-tree items.');
    const general = within(screen.getByRole('region', { name: 'General' }));
    const report = general.getByRole('listitem', { name: 'Report a bug' });
    expect(
      within(report).getByText(formatShortcut('report-bug'), { selector: 'kbd' }),
    ).toBeVisible();
    expect(within(report).getByText('OpenKnowledge Desktop')).toBeVisible();
    expect(
      within(general.getByRole('listitem', { name: 'Settings' })).getByText('Open Settings.'),
    ).toBeVisible();
  },
);

test('the web app returns the Hotkeys address to personal settings', async () => {
  const router = mount('web', '/~/account/hotkeys');
  expect(await screen.findByRole('heading', { name: 'Appearance and editing' })).toBeVisible();
  expect(router.state.location.pathname).toBe('/~/account');
  const sidebar = within(screen.getByRole('navigation', { name: 'Settings sidebar' }));
  expect(
    within(sidebar.getByRole('list', { name: 'You' })).getByRole('link', {
      name: 'Diagnostics',
    }),
  ).toHaveAttribute('href', '/~/account/diagnostics');
  expect(sidebar.queryByRole('link', { name: 'Hotkeys' })).toBeNull();
});
