import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AccountPagesNav } from './AccountPagesNav';
import { useAccountReturn } from './account-return';
import type { ShellRouterContext } from './router-context';
import { SettingsPageHeading } from './SettingsPageHeading';
import { useAccountSettingsPages } from './use-account-settings-pages';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetPageAccountForTests();
});

const ORIGIN = { workspace: 'acme', project: 'notes' };

function accountPage(title: string, path: string) {
  return function AccountPageStandIn() {
    const origin = useAccountReturn();
    return (
      <>
        <AccountPagesNav
          origin={origin}
          pages={useAccountSettingsPages().filter((page) => page.layer === 'account')}
          label="You"
        />
        <SettingsPageHeading arrivalPath={path}>{title}</SettingsPageHeading>
      </>
    );
  };
}

async function mountAccountPage(href = '/~/account', desktopWindow = false) {
  if (desktopWindow) {
    vi.stubGlobal('okDesktop', { platform: 'darwin' });
    bindPageAccount('account-ada');
  }
  const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: Outlet,
  });
  const routeTree = root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: '/~/account',
      component: accountPage('Appearance and editing', '/~/account'),
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/~/account/workspaces',
      component: accountPage('Workspaces', '/~/account/workspaces'),
    }),
  ]);
  const router = createRouter({
    routeTree,
    context: desktopWindow ? { windowKind: 'main' } : {},
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    await router.navigate({ href, state: { accountReturn: ORIGIN } });
  });
  await act(async () => {
    renderWithI18n(
      <ShellSidebarProvider>
        <RouterProvider router={router} />
      </ShellSidebarProvider>,
    );
  });
  return router;
}

function accountLinks() {
  const nav = screen.getByRole('list', { name: 'You' });
  return {
    preferences: within(nav).getByRole('link', { name: 'Appearance and editing' }),
    workspaces: within(nav).getByRole('link', { name: 'Workspaces' }),
  };
}

describe('the account pages nav', () => {
  test('a signed-in desktop window lists its personal settings pages', async () => {
    await mountAccountPage('/~/account', true);

    const nav = await screen.findByRole('list', { name: 'You' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Profile', 'Appearance and editing', 'Hotkeys', 'Workspaces']);
  });

  test('marks Appearance and editing as the current account page and links to Workspaces', async () => {
    await mountAccountPage();
    await screen.findByRole('heading', { name: 'Appearance and editing' });

    const { preferences, workspaces } = accountLinks();
    expect(preferences.getAttribute('aria-current')).toBe('page');
    expect(workspaces.getAttribute('aria-current')).toBeNull();
  });

  test('Workspaces opens in one step, becomes the only current page, keeps the way back, and takes focus at its heading', async () => {
    const router = await mountAccountPage();
    await screen.findByRole('heading', { name: 'Appearance and editing' });

    await userEvent.click(accountLinks().workspaces);
    const heading = await screen.findByRole('heading', { name: 'Workspaces' });

    expect(router.state.location.pathname).toBe('/~/account/workspaces');
    expect(router.state.location.state.accountReturn).toEqual(ORIGIN);
    const { preferences, workspaces } = accountLinks();
    expect(workspaces.getAttribute('aria-current')).toBe('page');
    expect(preferences.getAttribute('aria-current')).toBeNull();
    expect(document.activeElement).toBe(heading);
  });

  test('an account address with a query string still marks its own page, and only that page, as current', async () => {
    await mountAccountPage('/~/account/workspaces?from=bookmark');
    await screen.findByRole('heading', { name: 'Workspaces' });

    const { preferences, workspaces } = accountLinks();
    expect(workspaces.getAttribute('aria-current')).toBe('page');
    expect(preferences.getAttribute('aria-current')).toBeNull();
  });
});
