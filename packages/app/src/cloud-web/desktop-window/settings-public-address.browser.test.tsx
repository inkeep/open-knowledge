import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { INVITATION_LIFETIME_DAYS } from '@inkeep/openknowledge-core/public-api-values';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { WebCreateBrainDialog } from '@/components/launcher/WebCreateBrainDialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { ListedWorkspace } from '@/lib/data/settings-section-harness.test-helper';
import { createSameOriginSettingsWriteHost } from '@/lib/data/settings-write-host.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { toast } from '@/lib/toast';
import { BrainGeneralSection } from '@/settings/sections/BrainGeneralSection';
import { WorkspaceGeneralSection } from '@/settings/sections/WorkspaceGeneralSection';
import { WorkspaceMembersSection } from '@/settings/sections/WorkspaceMembersSection';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AccountAgentConnectionsPage } from '../AccountPage';
import type { ShellRouterContext } from '../router-context';
import { DESKTOP_CLOUD_SERVER } from './desktop-window.test-helper';
import { askThisComputerWhoIsSignedIn } from './this-computer-account';

const cloudHost = new URL(DESKTOP_CLOUD_SERVER).host;
const workspace = { workspaceId: 'ws_acme', alias: 'acme', name: 'Acme' };
const invitation = { id: 'inv_teammate', email: 'teammate@example.test' };
const brain = {
  brainId: '0195ca00-0000-7000-8000-000000000001',
  workspaceId: workspace.workspaceId,
  alias: 'team-plans',
  name: 'Team plans',
};
const accountId = SETTINGS_API_ACCOUNT.id;

beforeEach(async () => {
  const invitedAt = Date.now();
  const fake = installSettingsApi({
    workspaces: [
      {
        ...workspace,
        invitations: [
          {
            kind: 'workspace',
            ...invitation,
            role: 'member',
            status: 'pending',
            createdAt: new Date(invitedAt).toISOString(),
            expiresAt: new Date(invitedAt + INVITATION_LIFETIME_DAYS * 86_400_000).toISOString(),
            brains: [],
          },
        ],
      },
    ],
    brains: [brain],
  });
  onTestFinished(() => fake.uninstall());
  const endpoint = createLocalEndpointStandIn();
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId,
    email: null,
    saved: true,
  }));
  const desktop = createDesktopClients({ cloudServer: DESKTOP_CLOUD_SERVER, ...endpoint.inputs });
  installClients(desktop);
  expect(location.origin).not.toBe(DESKTOP_CLOUD_SERVER);
  await expect(desktop.session.read(new AbortController().signal)).resolves.toEqual({
    status: 'signed-in',
    account: { server: DESKTOP_CLOUD_SERVER, accountId },
  });
  await expect(askThisComputerWhoIsSignedIn()).resolves.toBe('answered');
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  queryClient.clear();
});

function mount(surface: ReactElement) {
  const clipboard = vi.fn<(address: string) => Promise<void>>().mockResolvedValue();
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: { clipboard: { writeText: clipboard } },
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        {surface}
        <BaseToaster />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return clipboard;
}

test('desktop workspace settings show, copy and email the public address', async () => {
  const clipboard = mount(
    <WorkspaceGeneralSection
      host={createSameOriginSettingsWriteHost()}
      scope={{ layer: 'workspace', accountId, workspaceId: workspace.workspaceId }}
      location={workspace.name}
      open={() => {}}
      deleted={() => {}}
      unavailable={() => null}
    />,
  );
  const details = within(await screen.findByRole('region', { name: 'Workspace details' }));
  expect.soft(details.getByTitle(/\/acme$/)).toHaveAttribute('title', `${cloudHost}/acme`);
  const support = details.getByRole<HTMLAnchorElement>('link', {
    name: 'support@openknowledge.com',
  });
  expect
    .soft(new URL(support.href).searchParams.get('body'))
    .toContain(`${DESKTOP_CLOUD_SERVER}/acme`);
  await userEvent.click(details.getByRole('button', { name: 'Copy workspace URL' }));
  expect(clipboard).toHaveBeenCalledWith(`${DESKTOP_CLOUD_SERVER}/acme`);
});

test('desktop Members copies the public invitation link without an open brain', async () => {
  const host = createSameOriginSettingsWriteHost();
  const clipboard = mount(
    <ListedWorkspace host={host} accountId={accountId} workspaceId={workspace.workspaceId}>
      {(entry) => (
        <WorkspaceMembersSection
          host={host}
          scope={{ layer: 'workspace', accountId, workspaceId: workspace.workspaceId }}
          entry={entry}
          location={workspace.name}
          companyDomain={null}
          open={() => {}}
          left={() => {}}
          openProjectPeople={() => {}}
          unavailable={() => null}
        />
      )}
    </ListedWorkspace>,
  );

  await userEvent.click(
    await screen.findByRole('button', { name: `More actions for ${invitation.email}` }),
  );
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }));

  expect(clipboard).toHaveBeenCalledWith(`${DESKTOP_CLOUD_SERVER}/invitations/${invitation.id}`);
});

test('desktop brain settings show and copy the public addresses and use the public URL prefix', async () => {
  const clipboard = mount(
    <BrainGeneralSection
      host={createSameOriginSettingsWriteHost()}
      scope={{
        layer: 'project',
        accountId,
        workspaceId: workspace.workspaceId,
        brainId: brain.brainId,
      }}
      location={brain.name}
      open={() => {}}
      moved={() => {}}
      deleted={() => {}}
      unavailable={() => null}
      workspaceName={workspace.name}
      workspaceAlias={workspace.alias}
    />,
  );
  const details = within(await screen.findByRole('region', { name: 'Brain details' }));

  expect
    .soft(details.getByTitle(/\/team-plans$/))
    .toHaveAttribute('title', `${cloudHost}/acme/team-plans`);
  expect.soft(details.getByTitle(`${cloudHost}/mcp`)).toHaveAttribute('title', `${cloudHost}/mcp`);
  await userEvent.click(details.getByRole('button', { name: 'Copy brain URL' }));
  expect.soft(clipboard).toHaveBeenLastCalledWith(`${DESKTOP_CLOUD_SERVER}/acme/team-plans`);
  await userEvent.click(details.getByRole('button', { name: 'Copy MCP address' }));
  expect.soft(clipboard).toHaveBeenLastCalledWith(`${DESKTOP_CLOUD_SERVER}/mcp`);

  await userEvent.click(details.getByRole('button', { name: 'Edit URL' }));
  const edit = within(await screen.findByRole('dialog', { name: 'Edit URL' }));
  const field = edit.getByRole('textbox');
  expect.soft(field).toHaveAccessibleName(`URL ${cloudHost}/acme/`);
  await userEvent.fill(field, 'updated-plans');
  await userEvent.click(edit.getByRole('button', { name: 'Save' }));
  const confirmation = await screen.findByText(/^URL set to /);
  expect(confirmation).toHaveTextContent(`URL set to ${cloudHost}/acme/updated-plans`);
});

test('desktop account settings show and copy the public MCP address without an open brain', async () => {
  const router = createRouter({
    routeTree: createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
      component: AccountAgentConnectionsPage,
    }),
    context: { windowKind: 'main' },
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  const clipboard = mount(<RouterProvider router={router} />);
  const section = within(await screen.findByRole('region', { name: 'Connect an AI tool' }));
  expect.soft(section.getByTitle(/\/mcp$/)).toHaveAttribute('title', `${cloudHost}/mcp`);
  await userEvent.click(section.getByRole('button', { name: 'Copy MCP address' }));
  expect(clipboard).toHaveBeenCalledWith(`${DESKTOP_CLOUD_SERVER}/mcp`);
});

test('desktop New brain previews and announces the public address', async () => {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: DESKTOP_CLOUD_SERVER,
    fetch: async (url, init) => {
      expect(init.method).toBe('GET');
      expect(new URL(url).pathname).toBe(
        `/v1/workspaces/${workspace.workspaceId}/brain-aliases/preview`,
      );
      return Response.json({ alias: 'release-notes' });
    },
  });
  mount(
    <WebCreateBrainDialog
      open
      onOpenChange={() => {}}
      api={api}
      workspaces={[
        {
          ...workspace,
          kind: 'team',
          canCreateBrains: true,
          canInviteMembers: true,
          canManageMembers: true,
          canManageBilling: true,
          canDelete: true,
          plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
          billing: null,
          lastOpenedAt: null,
        },
      ]}
      onCreated={() => {}}
      onSignedOut={() => {}}
      finalFocus={{ current: null }}
    />,
  );
  const dialog = within(await screen.findByRole('dialog', { name: 'Create new brain' }));
  await userEvent.fill(dialog.getByRole('textbox', { name: 'Brain name' }), 'Release notes');

  const preview = dialog.getByTestId('web-create-url');
  await waitFor(() => expect(preview.textContent).toBe(`URL: ${cloudHost}/acme/release-notes`));
  expect(dialog.getByTestId('web-create-url-announcement')).toHaveTextContent(
    `URL: ${cloudHost}/acme/release-notes`,
  );
});
