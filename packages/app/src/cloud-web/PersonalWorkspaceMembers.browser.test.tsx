import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { WorkspaceSettingsPage } from './SettingsPages';

const PERSONAL: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_sam',
  name: 'Sam',
  alias: 'sam',
  role: 'owner',
  kind: 'personal',
  members: [
    {
      ...SETTINGS_API_ACCOUNT,
      userId: SETTINGS_API_ACCOUNT.id,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
  ],
};

const TEAM: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  kind: 'team',
  members: [
    {
      ...SETTINGS_API_ACCOUNT,
      userId: SETTINGS_API_ACCOUNT.id,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
  ],
};

const PERSONAL_BRAIN: SettingsApiBrainSeed = {
  brainId: 'b0000001-0000-4000-8000-000000000000',
  workspaceId: PERSONAL.workspaceId,
  name: 'Notes',
  alias: 'notes',
  role: 'owner',
};

function openSettings(
  address: string,
  workspaces: readonly SettingsApiWorkspaceSeed[] = [PERSONAL],
  brains: readonly SettingsApiBrainSeed[] = [],
) {
  const fake = installSettingsApi({ workspaces, brains });
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
    fake.uninstall();
  });
  const root = createRootRoute({ component: Outlet });
  const workspaceSettings = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/~/settings/$',
    component: function WorkspaceSettings() {
      const { workspace, _splat } = workspaceSettings.useParams();
      return <WorkspaceSettingsPage alias={workspace} sectionId={_splat} />;
    },
  });
  const setup = createRoute({
    getParentRoute: () => root,
    path: '/setup',
    component: () => <h1>Set up a workspace</h1>,
  });
  const router = createRouter({
    routeTree: root.addChildren([workspaceSettings, setup]),
    history: createMemoryHistory({ initialEntries: [address] }),
    scrollRestoration: false,
    disableGlobalCatchBoundary: true,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { router };
}

test('a Personal workspace Members page explains that adding people needs a Team workspace and links to creating one', async () => {
  const { router } = openSettings('/sam/~/settings/members');

  await screen.findByRole('heading', { name: 'Members', level: 1 });
  expect(await screen.findByText('Add people in a Team workspace')).toBeTruthy();
  expect(
    screen.getByText(
      'This Personal workspace is just for you. To share a brain with others, create a Team workspace and move the brain there.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Move a brain' })).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /invite/i })).toBeNull();

  const create = screen.getByRole('link', { name: 'Create a Team workspace' });
  expect(create).toHaveAttribute('href', '/setup?start=team');

  await userEvent.click(create);
  await screen.findByRole('heading', { name: 'Set up a workspace' });
  await waitFor(() => expect(router.state.resolvedLocation?.href).toBe('/setup?start=team'));
});

test("a Personal workspace Members page points someone who already has a Team workspace to moving a brain from the brain's settings", async () => {
  openSettings('/sam/~/settings/members', [PERSONAL, TEAM], [PERSONAL_BRAIN]);

  await screen.findByRole('heading', { name: 'Members', level: 1 });
  expect(
    await screen.findByText(
      "This Personal workspace is just for you. To share a brain with others, move it to a Team workspace from the brain's settings.",
    ),
  ).toBeTruthy();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(screen.queryByRole('link', { name: 'Create a Team workspace' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Move a brain' })).toBeNull();
});

test('a Team workspace the person cannot add brains to still leaves the Personal Members page offering a new Team workspace', async () => {
  openSettings('/sam/~/settings/members', [
    PERSONAL,
    { ...TEAM, role: 'member', canCreateBrains: false },
  ]);

  await screen.findByRole('heading', { name: 'Members', level: 1 });
  expect(await screen.findByRole('link', { name: 'Create a Team workspace' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Move a brain' })).toBeNull();
});
