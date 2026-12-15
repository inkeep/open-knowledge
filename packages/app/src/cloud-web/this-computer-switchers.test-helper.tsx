import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { expect, onTestFinished, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { SidebarHeader, SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { thisComputerLabel } from '@/lib/platform-labels';
import {
  installNotificationsApi,
  unreadNotifications,
} from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellDirection } from './ShellDirection';
import { SignedOutSwitcher } from './SignedOutSwitcher';
import type { GuestWorkspace } from './shared-files';
import { shellQueries } from './shell-data';
import { deriveShellListLoad } from './shell-list-load-state';
import { shellWorkspaces } from './shell-lists';
import type { ThisComputerPlace } from './ThisComputerGroup';
import type { AccountSignInAction } from './this-mac-home-inputs';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

export function thisComputerPlace(overrides: Partial<ThisComputerPlace> = {}): ThisComputerPlace {
  return {
    label: thisComputerLabel('darwin'),
    current: false,
    open: vi.fn<() => void>(),
    ...overrides,
  };
}

export function signInAction(overrides: Partial<AccountSignInAction> = {}): AccountSignInAction {
  return {
    waiting: overrides.waiting ?? false,
    start: vi.fn<() => void>(),
    stopWaiting: vi.fn<() => void>(),
    unavailable: null,
    ...overrides,
    browserWaiting: overrides.browserWaiting ?? overrides.waiting ?? false,
  };
}

function mountInSidebar(Switcher: () => ReactElement, collapsed: boolean, release: () => void) {
  const client = createQueryClient();
  onTestFinished(async () => {
    try {
      await userEvent.unhover(document.body);
      cleanup();
      client.clear();
    } finally {
      release();
    }
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ShellSidebarProvider defaultOpen={!collapsed}>
          <ShellSidebar aria-label="Workspace">
            <SidebarHeader>
              <SidebarMenu>
                <SidebarMenuItem>
                  <Switcher />
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarHeader>
          </ShellSidebar>
        </ShellSidebarProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  renderWithI18n(
    <QueryClientProvider client={client}>
      <ShellDirection>
        <RouterProvider router={router} />
      </ShellDirection>
    </QueryClientProvider>,
  );
  return client;
}

interface SignedInInputs {
  readonly thisComputer: ThisComputerPlace | undefined;
  readonly currentAlias: string | null;
  readonly guests: readonly GuestWorkspace[];
  readonly unread: ReadonlyMap<string, number>;
}

export function renderSignedInSwitcher({
  api = {},
  prepare,
  collapsed = false,
  ...initial
}: Partial<SignedInInputs> & {
  api?: SettingsApiOptions;
  prepare?: (fake: SettingsApiFake) => void;
  collapsed?: boolean;
}) {
  const inputs: SignedInInputs = {
    thisComputer: undefined,
    currentAlias: null,
    guests: [],
    unread: new Map(),
    ...initial,
  };
  const notifications = installNotificationsApi();
  for (const [workspaceId, unread] of inputs.unread)
    notifications.items.push(...unreadNotifications(unread, { workspaceId }));
  const fake = installSettingsApi(api);
  prepare?.(fake);
  function SignedInSwitcher() {
    const query = useQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces());
    const load = deriveShellListLoad(query);
    const workspaces = load.kind === 'ready' ? shellWorkspaces(load.data) : null;
    const current =
      workspaces?.find((workspace) => workspace.alias === inputs.currentAlias) ?? null;
    return (
      <WorkspaceSwitcher
        accountId={SETTINGS_API_ACCOUNT.userId}
        query={query}
        workspaces={workspaces}
        joining={[]}
        current={current}
        guests={inputs.guests}
        currentGuest={null}
        thisComputer={inputs.thisComputer}
        othersUnread={[...inputs.unread].some(
          ([workspaceId, unread]) => unread > 0 && workspaceId !== current?.workspaceId,
        )}
      />
    );
  }
  return { client: mountInSidebar(SignedInSwitcher, collapsed, () => fake.uninstall()) };
}

interface SignedOutInputs {
  readonly thisComputer: ThisComputerPlace;
  readonly signIn: AccountSignInAction;
}

export function renderSignedOutSwitcher({
  collapsed = false,
  ...initial
}: Partial<SignedOutInputs> & { collapsed?: boolean }) {
  const inputs: SignedOutInputs = {
    thisComputer: thisComputerPlace({ current: true }),
    signIn: signInAction(),
    ...initial,
  };
  function SignedOut() {
    return <SignedOutSwitcher thisComputer={inputs.thisComputer} signIn={inputs.signIn} />;
  }
  mountInSidebar(SignedOut, collapsed, () => {});
}

export function switcherList() {
  return screen.findByRole('dialog', { name: 'Switch workspace' });
}

export async function expectSwitcherClosed() {
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Switch workspace' })).toBeNull(),
  );
}

export function groupNames(list: HTMLElement): string[] {
  return within(list)
    .getAllByRole('group')
    .map((group) => {
      const heading = group.getAttribute('aria-labelledby');
      return heading === null ? '' : (document.getElementById(heading)?.textContent ?? '');
    });
}
