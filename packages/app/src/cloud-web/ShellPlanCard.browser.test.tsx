import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { SidebarMenu } from '@/components/ui/base-sidebar';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { createQueryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { PLAN_IDS, TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellPlanCard } from './ShellPlanCard';
import type { ShellWorkspace } from './shell-lists';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

let stylesheet: HTMLStyleElement;
let dispose = () => {};

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());
afterEach(() => {
  cleanup();
  dispose();
});

function mountCard(canUpdate: boolean, collapsed = false) {
  const api = installSettingsApi();
  const client = createQueryClient();
  dispose = () => {
    client.clear();
    api.uninstall();
  };
  const workspace: ShellWorkspace = {
    workspaceId: 'wsp_acme',
    name: 'Acme',
    alias: 'acme',
    kind: 'team',
    plan: TEAMS_PRO_PLAN,
    trial: {
      status: 'active',
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      planId: PLAN_IDS.teamsPro,
    },
    billing: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    sharesName: false,
    canUpdate,
    canManageBilling: canUpdate,
    canManageMembers: canUpdate,
  };
  const root = createRootRoute({
    component: () => (
      <ShellSidebarProvider defaultOpen={!collapsed}>
        <ShellSidebar>
          <SidebarMenu>
            <ShellPlanCard workspace={workspace} />
          </SidebarMenu>
        </ShellSidebar>
        <Outlet />
      </ShellSidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/', component: () => null }),
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/~/settings/$',
        component: () => <h1>Billing</h1>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

test.each([false, true])(
  'a member sees a static trial label (collapsed: %s)',
  async (collapsed) => {
    mountCard(false, collapsed);
    const card = await screen.findByTestId('shell-plan-card');
    expect(card.textContent).toBe('Teams Pro trial');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(card.tabIndex).toBe(-1);
    expect(getComputedStyle(card).borderTopWidth).toBe('0px');
    const background = getComputedStyle(card).backgroundColor;
    const color = getComputedStyle(card).color;
    await userEvent.hover(card);
    expect(getComputedStyle(card).backgroundColor).toBe(background);
    expect(getComputedStyle(card).color).toBe(color);
    expect(getComputedStyle(card).cursor).not.toBe('pointer');
  },
);

test('an owner can open Billing from the trial card', async () => {
  mountCard(true);
  const link = await screen.findByRole('link', { name: 'Teams Pro trial. Open billing' });
  expect(link.getAttribute('href')).toBe('/acme/~/settings/billing');
  await userEvent.click(link);
  expect(await screen.findByRole('heading', { name: 'Billing' })).toBeTruthy();
});
