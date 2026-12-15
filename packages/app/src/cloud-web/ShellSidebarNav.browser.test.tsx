import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { localStorageNames } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { ONBOARDING_CARD_STORAGE_KEY } from '@/lib/onboarding-card-store';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { FileAccess } from './file-access';
import type { ShellRouterContext } from './router-context';
import { ShellSidebarNav } from './ShellSidebarNav';
import { shellQueries } from './shell-data';
import { THIS_COMPUTER_HOME_PATH } from './this-computer-paths';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' as const };
const HANDBOOK = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'viewer' as const,
};

let fake: SettingsApiFake | undefined;

afterEach(() => {
  cleanup();
  queryClient.clear();
  fake?.uninstall();
  fake = undefined;
  for (const name of localStorageNames())
    if (name.endsWith(ONBOARDING_CARD_STORAGE_KEY)) localStorage.removeItem(name);
});

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: ACME.workspaceId,
  brainId: 'b000001e-0000-4000-8000-000000000000',
  documentId: '00000000-0000-4000-8000-0000000000f1',
  docName: 'launch-plan',
  docExt: '.md',
  principalId: 'usr_settings',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function renderSidebarAt(
  path: string,
  {
    fileAccess = null,
    workspaces = [ACME],
    brains = fileAccess === null ? [HANDBOOK] : [],
    beforeRender = () => {},
    desktopWindow = false,
  }: {
    fileAccess?: FileAccess | null;
    workspaces?: readonly SettingsApiWorkspaceSeed[];
    brains?: readonly SettingsApiBrainSeed[];
    beforeRender?: (api: SettingsApiFake) => void;
    desktopWindow?: boolean;
  } = {},
) {
  installNotificationsApi();
  fake = installSettingsApi({ workspaces, brains });
  beforeRender(fake);
  const rootRoute = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: () => (
      <ShellSidebarProvider defaultOpen>
        <ShellSidebarNav brainSignOut={null} settingsReturn={null} />
        <Outlet />
      </ShellSidebarProvider>
    ),
  });
  const page = (title: string) => () => <h1>{title}</h1>;
  const brainRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$workspace/$brain',
    validateSearch: brainSettingsSearch,
    beforeLoad: () => ({ access: fileAccess }),
    component: Outlet,
  });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: '/$workspace', component: page('Home') }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: `${THIS_COMPUTER_HOME_PATH}/`,
      component: page('This computer'),
    }),
    brainRoute.addChildren([
      createRoute({ getParentRoute: () => brainRoute, path: '/', component: page('Project') }),
    ]),
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/$workspace/~/settings/$',
      component: page('Workspace settings'),
    }),
  ]);
  const router = createRouter({
    routeTree,
    context: desktopWindow ? { windowKind: 'main' } : {},
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <BaseToaster />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

async function settingsLink(): Promise<HTMLAnchorElement> {
  const link = await screen.findByRole('link', { name: 'Settings' });
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Settings is not a link');
  return link;
}

describe('the sidebar Manage team link', () => {
  test.each(['owner', 'admin'] as const)(
    'sits under Home for a team workspace %s and opens the Members settings page',
    async (role) => {
      const router = renderSidebarAt('/acme', { workspaces: [{ ...ACME, role }] });
      await screen.findByRole('heading', { name: 'Home' });

      const link = await screen.findByRole('link', { name: 'Manage team' });
      const nav = screen.getByRole('navigation', { name: 'Workspace' });
      const items = [...nav.querySelectorAll('a, button')].map((item) => item.textContent?.trim());
      expect(items.indexOf('Manage team')).toBe(items.indexOf('Home') + 1);

      await userEvent.click(link);

      await screen.findByRole('heading', { name: 'Workspace settings' });
      expect(router.state.location.pathname).toBe('/acme/~/settings/members');
    },
  );

  test.each([
    { person: 'a member', workspace: ACME },
    {
      person: 'the owner of a personal workspace',
      workspace: { ...ACME, role: 'owner' as const, kind: 'personal' as const },
    },
  ])('is not offered to $person', async ({ workspace }) => {
    renderSidebarAt('/acme', { workspaces: [workspace] });
    await screen.findByRole('heading', { name: 'Home' });
    await settingsLink();
    await waitFor(() =>
      expect(
        screen.getByRole('link', { name: 'Settings' }).getAttribute('aria-disabled'),
      ).toBeNull(),
    );

    expect(screen.queryByRole('link', { name: 'Manage team' })).toBeNull();
  });
});

describe('the sidebar Settings link', () => {
  test.each([
    { path: '/acme', heading: 'Home' },
    { path: '/acme/handbook/', heading: 'Project' },
  ])('waits for workspace access before opening Settings from $path', async ({ path, heading }) => {
    const installed = Promise.withResolvers<ReturnType<SettingsApiFake['hold']>>();
    const router = renderSidebarAt(path, {
      beforeRender: (api) => {
        const pending = api.hold('workspaces.list');
        onTestFinished(pending.release);
        installed.resolve(pending);
      },
    });
    const pending = await installed.promise;
    await pending.reached;
    await screen.findByRole('heading', { name: heading });
    const link = await settingsLink();
    screen.getByRole('link', { name: 'Home' }).focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(link);
    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(link.getAttribute('href')).toBeNull();

    link.click();
    await router.load();
    expect(router.history.location.pathname).toBe(path);

    pending.release();
    await userEvent.click(link);
    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });

  test('inside a brain opens the workspace settings, not the brain’s, and is not shown as current', async () => {
    const router = renderSidebarAt('/acme/handbook/');
    await screen.findByRole('heading', { name: 'Project' });

    const link = await settingsLink();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));
    expect(link.getAttribute('aria-current')).toBeNull();

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });

  test('outside a brain opens the workspace settings, and Home is the current page', async () => {
    const router = renderSidebarAt('/acme');
    await screen.findByRole('heading', { name: 'Home' });

    const link = await settingsLink();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));
    expect(link.getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBe('page');

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });

  test('with only a shared file open, opens the workspace settings rather than the brain’s', async () => {
    const router = renderSidebarAt('/acme/private/#/launch-plan', { fileAccess: SHARED_FILE });
    await screen.findByRole('heading', { name: 'Project' });

    const link = await settingsLink();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });
});

describe('with brain settings open', () => {
  test('the sidebar stays the workspace sidebar, with no settings list or way back in it', async () => {
    renderSidebarAt('/acme/handbook/?settings=general');
    await screen.findByRole('heading', { name: 'Project' });

    expect(await settingsLink()).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Back to brain' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Back to workspace settings' })).toBeNull();
  });
});

describe('the onboarding checklist', () => {
  const GLOBEX = {
    workspaceId: 'ws_globex',
    name: 'Globex',
    alias: 'globex',
    role: 'member' as const,
  };
  const EMPTY_HANDBOOK = { ...HANDBOOK, storedBytes: { text: 0, files: 0 } };
  const WRITTEN_HANDBOOK = { ...HANDBOOK, storedBytes: { text: 12, files: 0 } };
  const checklist = () => page.getByRole('region', { name: 'Get set up' });
  const rows = () =>
    checklist()
      .getByRole('listitem')
      .elements()
      .map((row) => row.textContent);

  function usageRead(workspaceId: string) {
    return queryClient.getQueryState(
      shellQueries(SETTINGS_API_ACCOUNT.userId).workspaceUsage(workspaceId).queryKey,
    )?.status;
  }

  test('shows on the home of a workspace that has nothing in it yet', async () => {
    renderSidebarAt('/acme', { brains: [] });
    await expect.element(checklist()).toBeVisible();
    expect(checklist().element().closest('[data-slot="sidebar-footer"]')).not.toBeNull();
    expect(rows()).toEqual(['Create a brain', 'Create a file', 'Use with agents']);
  });

  test('counts a brain with nothing in it', async () => {
    renderSidebarAt('/acme', { brains: [EMPTY_HANDBOOK] });
    await expect.element(checklist()).toBeVisible();
    await expect
      .poll(rows)
      .toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
  });

  test('never shows in a workspace that already has files', async () => {
    renderSidebarAt('/acme', { brains: [WRITTEN_HANDBOOK] });
    await expect.poll(() => usageRead(ACME.workspaceId)).toBe('success');
    await settingsLink();
    expect(checklist().query()).toBeNull();
  });

  test('never shows to someone who cannot create a brain, and reads nothing for it', async () => {
    renderSidebarAt('/acme', { workspaces: [{ ...ACME, canCreateBrains: false }], brains: [] });
    const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
    await expect
      .poll(() => queryClient.getQueryState(queries.brains(ACME.workspaceId).queryKey)?.status)
      .toBe('success');
    await expect
      .poll(() => queryClient.getQueryState(queries.workspaces().queryKey)?.status)
      .toBe('success');
    expect(usageRead(ACME.workspaceId)).not.toBe('success');
    await settingsLink();
    expect(checklist().query()).toBeNull();
  });

  test('does not show while it cannot tell whether the workspace has files', async () => {
    renderSidebarAt('/acme', {
      brains: [],
      beforeRender: (api) => {
        onTestFinished(api.failEvery('workspaces.get', { status: 403 }));
      },
    });
    await expect.poll(() => usageRead(ACME.workspaceId)).toBe('error');
    await settingsLink();
    expect(checklist().query()).toBeNull();
  });

  test('stays out of workspace settings', async () => {
    renderSidebarAt('/acme', { brains: [] });
    await expect.element(checklist()).toBeVisible();
    await page.getByRole('link', { name: 'Settings' }).click();
    await screen.findByRole('heading', { name: 'Workspace settings' });
    await expect.element(checklist()).not.toBeInTheDocument();
  });

  test('dismissing it in one workspace leaves the others alone, and it stays dismissed', async () => {
    const workspaces = [ACME, GLOBEX];
    const router = renderSidebarAt('/acme', { workspaces, brains: [] });
    await expect.element(checklist()).toBeVisible();
    await checklist().getByRole('button', { name: 'Dismiss' }).click();
    await expect.element(checklist()).not.toBeInTheDocument();

    await router.navigate({ to: '/globex' });
    await expect.element(checklist()).toBeVisible();

    await router.navigate({ to: '/acme' });
    await expect.element(checklist()).not.toBeInTheDocument();
  });

  test('on this computer shows the checklist for the brains kept here, not the workspace one', async () => {
    installDesktopBridgeStandIn({ windowKind: 'main', answers: { recentBrains: () => [] } });
    queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, []);
    renderSidebarAt(`${THIS_COMPUTER_HOME_PATH}/`, {
      desktopWindow: true,
      brains: [WRITTEN_HANDBOOK],
    });
    await screen.findByRole('button', { name: /^Account menu for / });

    await expect.element(checklist()).toBeVisible();
    expect(checklist().element().closest('[data-slot="sidebar-footer"]')).not.toBeNull();
    expect(rows().slice(0, 2)).toEqual(['Create a brain', 'Create a file']);
  });
});
