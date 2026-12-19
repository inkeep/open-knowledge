import { type BrainRole, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { takeNewDocumentIntent } from '@/lib/new-doc-intent';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { ShellBrain, ShellWorkspace } from './shell-lists';
import { WorkspaceActions } from './WorkspaceActions';

const HOME_WORKSPACE: ShellWorkspace = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: false,
  canUpdate: false,
  canManageMembers: false,
};

function capabilitiesOf(role: BrainRole, workspaceReadOnly = false) {
  return brainCapabilities({ kind: 'role', role, workspaceReadOnly }).capabilities;
}

const HANDBOOK_BRAIN: ShellBrain = {
  brainId: 'prj_handbook',
  name: 'Handbook',
  description: '',
  alias: 'handbook',
  audience: 'team',
  role: 'editor',
  capabilities: capabilitiesOf('editor'),
  availability: 'ready',
  lastOpenedAt: null,
};
const ROADMAP_BRAIN: ShellBrain = {
  ...HANDBOOK_BRAIN,
  brainId: 'prj_roadmap',
  name: 'Roadmap',
  alias: 'roadmap',
  audience: 'restricted',
};

let installed: SettingsApiFake | undefined;

function renderHome(brains: readonly ShellBrain[], access?: ShellWorkspace['access']) {
  installed = installSettingsApi({
    workspaces: [
      {
        workspaceId: HOME_WORKSPACE.workspaceId,
        name: HOME_WORKSPACE.name,
        alias: HOME_WORKSPACE.alias,
        ...(access === undefined ? {} : { access, canCreateBrains: access.state !== 'read_only' }),
      },
    ],
    brains: brains.map((brain) => ({
      brainId: brain.brainId,
      workspaceId: HOME_WORKSPACE.workspaceId,
      name: brain.name,
      alias: brain.alias,
    })),
  });
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace',
        component: () => (
          <main>
            <WorkspaceActions
              accountId={SETTINGS_API_ACCOUNT.id}
              accountEmail={SETTINGS_API_ACCOUNT.email}
              workspace={access === undefined ? HOME_WORKSPACE : { ...HOME_WORKSPACE, access }}
              brains={brains}
              refreshBrains={() => {}}
            />
          </main>
        ),
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain/',
        component: () => <h1>Project page</h1>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/${HOME_WORKSPACE.alias}`] }),
    trailingSlash: 'preserve',
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

describe('New file on workspace Home', () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    takeNewDocumentIntent('');
    const fake = installed;
    installed = undefined;
    fake?.uninstall();
  });

  test.each([
    { state: 'full', offered: true },
    { state: 'read_only', offered: false },
  ] as const)(
    'offers New file in a workspace whose access is $state, as the listed capabilities say: $offered',
    async ({ state, offered }) => {
      renderHome(
        [{ ...HANDBOOK_BRAIN, capabilities: capabilitiesOf('editor', state === 'read_only') }],
        {
          state,
          readOnlyAt: '2027-01-31T12:00:00.000Z',
        },
      );

      await screen.findByRole('main');
      expect(screen.queryByRole('button', { name: 'New file' }) !== null).toBe(offered);
    },
  );

  test('asks which brain even when there is only one, then opens it in place ready to name the new file', async () => {
    const { router } = renderHome([HANDBOOK_BRAIN]);

    await userEvent.click(await screen.findByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });

    expect(router.state.location.pathname).toBe('/acme');
    expect(within(dialog).getByRole('combobox', { name: 'Brain' }).textContent).toBe('Handbook');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('heading', { name: 'Project page' })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/acme/handbook/');
    expect(router.state.location.hash).toBe('new-doc');
    expect(takeNewDocumentIntent(router.state.location.pathname)).toEqual({
      fileName: 'untitled.md',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('lists only the brains the person can add files to, leaving out one they can only view', async () => {
    renderHome([
      { ...HANDBOOK_BRAIN, role: 'viewer', capabilities: capabilitiesOf('viewer') },
      { ...ROADMAP_BRAIN, role: 'editor', capabilities: capabilitiesOf('editor') },
    ]);

    await userEvent.click(await screen.findByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Brain' }));

    await screen.findByRole('option', { name: /Roadmap/ });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Roadmap']);
  });

  test("shows each brain's Team or Private icon in the picker", async () => {
    renderHome([HANDBOOK_BRAIN, ROADMAP_BRAIN]);

    await userEvent.click(await screen.findByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Brain' }));

    const team = await screen.findByRole('option', { name: /Handbook/ });
    const restricted = screen.getByRole('option', { name: /Roadmap/ });
    expect(within(team).getByRole('img', { name: 'Team' })).toBeTruthy();
    expect(within(restricted).getByRole('img', { name: 'Private' })).toBeTruthy();
  });
});
