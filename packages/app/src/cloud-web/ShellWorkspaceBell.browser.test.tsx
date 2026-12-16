import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { use, useLayoutEffect, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  threadIdFor,
} from '@/notifications/notifications-api.test-helper';
import type { NotificationItem } from '@/notifications/notifications-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { FileAccess } from './file-access';
import { ShellFrame } from './ShellFrame';
import { ShellTopBar, type ShellTopBarSlotSetters } from './ShellTopBar';
import { ShellWorkspaceBell } from './ShellWorkspaceBell';
import { readSignedInAccount, shellQueries } from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const ACME_THREADS = 55;
const ROADMAP = {
  brainId: '7b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const HANDBOOK = {
  brainId: '8c2f3d45-6e7a-4b9c-8d1e-2f3a4b5c6d7e',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

let installed: SettingsApiFake | undefined;
let api: NotificationsApiFake;

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function renderBellAt(path: string, items: NotificationItem[], options: SettingsApiOptions = {}) {
  api = installNotificationsApi();
  api.items = items;
  installed = installSettingsApi({
    workspaces: [ACME, DOCS],
    brains: [ROADMAP, HANDBOOK],
    ...options,
  });
  const root = createRootRoute({ component: Outlet });
  const bell = () => <ShellWorkspaceBell />;
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: bell }),
      createRoute({ getParentRoute: () => root, path: '/$workspace/$brain', component: bell }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

const SHARED_FILE: FileAccess = {
  kind: 'file',
  brainId: '9d3a4e56-7f8b-4c0d-9e2f-3a4b5c6d7e8f',
  documentId: '00000000-0000-4000-8000-0000000000f1',
  docName: 'launch-plan',
  docExt: '.md',
  principalId: 'usr_bell',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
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

function renderTopBarWithSharedFileAt(path: string) {
  api = installNotificationsApi();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP] });
  const root = createRootRoute({ component: Outlet });
  const topBar = () => (
    <ShellSidebarProvider>
      <ShellTopBar slotSetters={NO_SLOTS} brainInert={false} actionsClaimed={false} />
    </ShellSidebarProvider>
  );
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: topBar }),
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        beforeLoad: () => ({ access: SHARED_FILE }),
        component: topBar,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function brainEntries(): NotificationItem[] {
  return [
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-roadmap') },
      workspaceId: ACME.workspaceId,
      brainId: ROADMAP.brainId,
      title: 'Q3 plan',
      latestAt: Date.now() - 60_000,
    }),
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
      workspaceId: ACME.workspaceId,
      brainId: HANDBOOK.brainId,
      title: 'Onboarding',
    }),
  ];
}

function bellLabel(): string | null {
  return screen.queryByTestId('notification-bell')?.getAttribute('aria-label') ?? null;
}

async function entryLabels(): Promise<string[]> {
  const popover = await screen.findByTestId('inbox-popover');
  const links = await within(popover).findAllByRole('link');
  return links.map((link) => {
    const label = link.getAttribute('aria-label') ?? '';
    return label.slice(0, label.lastIndexOf(','));
  });
}

describe('the web shell bell', () => {
  test("lists only its own workspace's notifications, paging to older ones with Load more", async () => {
    renderBellAt('/acme', [
      ...Array.from({ length: ACME_THREADS }, (_, index) =>
        inboxRow({
          subject: { kind: 'comment_thread', id: threadIdFor(`acme-thread-${index}`) },
          workspaceId: ACME.workspaceId,
          brainId: ROADMAP.brainId,
          title: `Acme plan ${index}`,
          latestAt: Date.now() - (index + 1) * 60_000,
        }),
      ).flat(),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('docs-thread') },
        workspaceId: DOCS.workspaceId,
        title: 'Docs secret',
      }),
    ]);
    await waitFor(() => expect(bellLabel()).toBe(`Inbox (${ACME_THREADS} unread)`));
    await userEvent.click(screen.getByTestId('notification-bell'));
    const firstPage = await entryLabels();
    expect(firstPage.length).toBeGreaterThan(0);
    expect(firstPage.length).toBeLessThan(ACME_THREADS);
    await userEvent.click(
      within(screen.getByTestId('inbox-popover')).getByRole('button', { name: 'Load more' }),
    );
    await waitFor(async () => expect(await entryLabels()).toHaveLength(ACME_THREADS));
    const labels = await entryLabels();
    expect(labels.every((label) => label.includes('Acme plan'))).toBe(true);
    expect(api.listRequests.every((request) => request.workspaceId === ACME.workspaceId)).toBe(
      true,
    );
    expect(
      within(screen.getByTestId('inbox-popover')).queryByRole('button', { name: 'Load more' }),
    ).toBeNull();
  });

  test('in a brain, still counts and lists the whole workspace, with no brain filter', async () => {
    renderBellAt('/acme/roadmap', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () =>
      expect((await entryLabels()).toSorted()).toEqual([
        'Unread: Alex replied in Onboarding, Handbook',
        'Unread: Alex replied in Q3 plan, Roadmap',
      ]),
    );
    expect(screen.queryByRole('combobox', { name: 'Filter by brain' })).toBeNull();
  });

  test('lowers its badge after a read in the inbox', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [firstRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');
    await userEvent.hover(firstRow);
    await userEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
  });

  test('Mark all as read clears the bell before the server answers', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));

    await userEvent.click(
      within(screen.getByTestId('inbox-popover')).getByRole('button', {
        name: 'Mark all as read',
      }),
    );

    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'workspace', workspaceId: ACME.workspaceId }]),
    );
    expect(bellLabel()).toBe('Inbox');
  });

  test('opening the inbox reads the count the bell already holds, asking the server for no count of its own', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const countsBefore = api.countRequests.length;

    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    await within(screen.getByTestId('inbox-popover')).findByRole('button', {
      name: 'Mark all as read',
    });

    expect(api.countRequests.length).toBe(countsBefore);
  });

  test("marking a row read lowers the bell and the all-workspace count by that row's unread notifications before the server answers", async () => {
    renderBellAt('/acme', [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-roadmap') },
        workspaceId: ACME.workspaceId,
        brainId: ROADMAP.brainId,
        title: 'Q3 plan',
        count: 4,
        unreadCount: 3,
        latestAt: Date.now() - 60_000,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
        workspaceId: ACME.workspaceId,
        brainId: HANDBOOK.brainId,
        title: 'Onboarding',
        count: 2,
        unreadCount: 2,
        latestAt: Date.now() - 120_000,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-docs') },
        workspaceId: DOCS.workspaceId,
        brainId: null,
      }),
    ]);
    const total = shellQueries(SETTINGS_API_ACCOUNT.userId).unreadCount(null);
    void queryClient.fetchQuery(total);
    await waitFor(() => expect(bellLabel()).toBe('Inbox (5 unread)'));
    await waitFor(() => expect(queryClient.getQueryData(total.queryKey)).toBe(6));
    const notificationIds = api.items
      .filter((item) => item.brainId === ROADMAP.brainId && item.readAt === null)
      .map(({ id }) => id);
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [roadmapRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (roadmapRow === undefined) throw new Error('the inbox lists no entries');

    await userEvent.hover(roadmapRow);
    await userEvent.click(
      within(roadmapRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );

    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    expect(queryClient.getQueryData(total.queryKey)).toBe(3);
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
    );
    releaseMarkRead();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(bellLabel()).toBe('Inbox (2 unread)');
  });

  test('on the workspace home, counts and lists the whole workspace', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
  });
});

const PRIVATE_PLANS_ID = '9d3a4e56-7f8b-4c0d-9e2f-3a4b5c6d7e8f';
const PRIVATE_PLANS = {
  brainId: PRIVATE_PLANS_ID,
  workspaceId: ACME.workspaceId,
  name: 'Private plans',
  alias: 'private-plans',
};
const SHARED_DOCUMENT_ID = '00000000-0000-4000-8000-0000000000f1';

function fileShared(): NotificationItem[] {
  return inboxRow({
    subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
    eventName: 'document_shared',
    workspaceId: ACME.workspaceId,
    brainId: PRIVATE_PLANS_ID,
    title: 'launch-plan',
  });
}

const LAUNCH_PLAN_SHARED = {
  id: SHARED_DOCUMENT_ID,
  brainId: PRIVATE_PLANS_ID,
  title: 'launch-plan',
  sharedBy: { userId: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspace: ACME,
  url: 'https://example.com/acme/private-plans/~/launch-plan',
};

describe('a file shared with you in the bell', () => {
  test('opens the file at its address, naming the file and who shared it but no brain', async () => {
    const router = renderBellAt('/acme', fileShared(), {
      brains: [ROADMAP, PRIVATE_PLANS],
      sharedFilePages: [[LAUNCH_PLAN_SHARED]],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = await screen.findByTestId('inbox-popover');
    const row = await within(popover).findByRole('link', {
      name: /Alex shared launch-plan with you/,
    });
    expect(row.getAttribute('href')).toBe('/acme/private-plans/~/launch-plan');
    expect(row.getAttribute('aria-label')).not.toMatch(/Private plans/);

    await userEvent.click(row);

    await waitFor(() =>
      expect({
        pathname: router.state.location.pathname,
        hash: router.state.location.hash,
      }).toEqual({ pathname: '/acme/private-plans/~/launch-plan', hash: '' }),
    );
  });

  test('opens nothing for a file that is no longer shared with you', async () => {
    renderBellAt('/acme', fileShared(), { sharedFilePages: [[]] });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = await screen.findByTestId('inbox-popover');
    await within(popover).findByText(/Alex shared launch-plan with you/);
    expect(within(popover).queryByRole('link', { name: /launch-plan/ })).toBeNull();
  });
});

describe('the top bar while only a shared file is open', () => {
  test("a workspace member keeps the workspace's bell, counting the whole workspace", async () => {
    renderTopBarWithSharedFileAt('/acme/private#/launch-plan');
    api.items = brainEntries();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
  });

  test('a guest in the workspace gets no bell', async () => {
    renderTopBarWithSharedFileAt('/globex/private#/launch-plan');
    await readSignedInAccount();
    await queryClient.fetchQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces());
    await screen.findByRole('button', { name: 'Resources' });
    expect(screen.queryByTestId('notification-bell')).toBeNull();
  });
});

function invitationForYou(workspaceId: string, workspaceName: string, fields = {}) {
  return {
    kind: 'workspace' as const,
    id: `inv-${workspaceId}`,
    workspaceId,
    workspaceAlias: workspaceId,
    workspaceName,
    invitedBy: {
      userId: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    email: 'sam@example.com',
    role: 'member' as const,
    status: 'pending',
    acceptedByYou: false,
    workspaceRole: 'member' as const,
    brains: [],
    member: false,
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z',
    ...fields,
  };
}

function invitationRows(): string[] {
  return within(screen.getByTestId('inbox-popover'))
    .queryAllByTestId('inbox-invitation-sentence')
    .map((sentence) => sentence.textContent ?? '');
}

describe('invitations for you in the web shell inbox', () => {
  test('lists your pending invitations at the top; Decline takes its invitation away and Join opens the joined workspace', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [
        invitationForYou('ws_northwind', 'Northwind', { workspaceRole: 'admin', role: 'admin' }),
        invitationForYou(ACME.workspaceId, ACME.name, { member: true }),
      ],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    await waitFor(() =>
      expect(invitationRows()).toEqual([
        'Ada Park invited you to the Northwind workspace as an admin',
        'Ada Park invited you to the Acme workspace',
      ]),
    );
    const popover = screen.getByTestId('inbox-popover');

    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Acme' }),
    );
    await waitFor(() =>
      expect(invitationRows()).toEqual([
        'Ada Park invited you to the Northwind workspace as an admin',
      ]),
    );
    expect(within(popover).getByRole('heading', { name: 'Invitations' })).toHaveFocus();

    await userEvent.click(within(popover).getByRole('button', { name: 'Join Northwind' }));
    await waitFor(() =>
      expect(router.state.location.href).toBe('/~/workspaces/ws_northwind?arrival=invited'),
    );
    expect(installed?.workspaces.map((workspace) => workspace.id)).toContain('ws_northwind');
  });

  test('Join on an invitation to the workspace you are in keeps you there and takes the invitation away', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou(ACME.workspaceId, ACME.name, { member: true })],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
    await waitFor(() => expect(within(popover).queryByTestId('inbox-invitations')).toBeNull());
    expect(within(popover).getByRole('heading', { name: 'Inbox' })).toHaveFocus();
    expect(router.state.location.href).toBe('/acme');
  });

  test('inside a brain, the bell counts pending invitations with the workspace and the inbox lists them', async () => {
    renderBellAt('/acme/roadmap', brainEntries(), {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (3 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    await waitFor(() =>
      expect(invitationRows()).toEqual(['Ada Park invited you to the Northwind workspace']),
    );
  });

  test('the bell counts each pending invitation until it is answered, and Mark all as read stays hidden with only invitations pending', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    await within(popover).findByRole('button', { name: 'Decline the invitation to Northwind' });
    expect(within(popover).queryByRole('button', { name: 'Mark all as read' })).toBeNull();
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Northwind' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
    expect(within(popover).getByRole('heading', { name: 'Inbox' })).toHaveFocus();
  });

  test('Join says and announces that it is joining while the accept is in flight', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    const join = await within(popover).findByRole('button', { name: 'Join Northwind' });
    const status = within(popover).getByTestId('inbox-join-status');
    expect(status.textContent).toBe('');
    const held = installed?.hold('me.invitations.accept');
    if (held === undefined) throw new Error('the settings API fake is not installed');
    try {
      await userEvent.click(join);
      await held.reached;
      const joining = await within(popover).findByRole('button', { name: 'Joining Northwind' });
      expect(joining.textContent).toBe('Joining');
      expect(status.textContent).toBe('Joining Northwind…');
    } finally {
      held.release();
    }
    await waitFor(() =>
      expect(router.state.location.href).toBe('/~/workspaces/ws_northwind?arrival=invited'),
    );
  });

  test('Join keeps its name and announces nothing while a Decline is in flight', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    const decline = await within(popover).findByRole('button', {
      name: 'Decline the invitation to Northwind',
    });
    const status = within(popover).getByTestId('inbox-join-status');
    const held = installed?.hold('me.invitations.decline');
    if (held === undefined) throw new Error('the settings API fake is not installed');
    try {
      await userEvent.click(decline);
      await held.reached;
      const join = within(popover).getByRole('button', { name: 'Join Northwind' });
      expect(join.textContent).toBe('Join');
      expect(status.textContent).toBe('');
    } finally {
      held.release();
    }
    await waitFor(() => expect(within(popover).queryByTestId('inbox-invitations')).toBeNull());
  });

  test('the bell counts every pending invitation past the first 100, and Join and Decline each take one away', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [
        invitationForYou(ACME.workspaceId, ACME.name, { member: true }),
        ...Array.from({ length: 100 }, (_, index) =>
          invitationForYou(`ws_crowd_${index}`, `Crowd ${index}`),
        ),
      ],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (101 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');

    await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
    await waitFor(() => expect(bellLabel()).toBe('Inbox (100 unread)'));
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Crowd 0' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (99 unread)'));
  });

  test('the inbox shows its notifications without invitation rows when the invitations read fails', async () => {
    renderBellAt('/acme', brainEntries(), {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    installed?.failNext('me.invitations.list', { status: 400 });
    installed?.failNext('me.invitations.list', { status: 400 });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    expect((await entryLabels()).length).toBeGreaterThan(0);
    await vi.waitFor(() =>
      expect(
        queryClient.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.userId).invitationsForYou())
          ?.status,
      ).toBe('error'),
    );
    expect(
      within(screen.getByTestId('inbox-popover')).queryByTestId('inbox-invitations'),
    ).toBeNull();
  });
});

function AcmeUnreadCount() {
  const host = use(AppHeaderHostContext);
  const claimActions = host?.claimActions;
  useLayoutEffect(() => claimActions?.(), [claimActions]);
  const unread = useQuery(
    shellQueries(SETTINGS_API_ACCOUNT.userId).unreadCount(ACME.workspaceId),
  ).data;
  return host?.actions ? <output aria-label="Unread in Acme">{unread ?? ''}</output> : null;
}

test('the shell keeps its notifications live while the page header holds its bell folded away', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  api = installNotificationsApi();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP, HANDBOOK] });
  const root = createRootRoute({ component: ShellFrame });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: AcmeUnreadCount,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/roadmap'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const count = await screen.findByLabelText('Unread in Acme');
  await waitFor(() => expect(count.textContent).toBe('0'));
  expect(screen.queryByTestId('notification-bell')).toBeNull();

  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).unreadCount(ACME.workspaceId);
  api.items = brainEntries();
  await expect
    .poll(() => {
      const unread = count.textContent;
      if (unread === '0' && queryClient.isFetching({ queryKey, exact: true }) === 0) {
        emitDocumentsChanged(['notifications']);
      }
      return unread;
    })
    .toBe('2');
});

test('the inbox stays open and in place while the page takes over the top bar actions', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  api = installNotificationsApi();
  api.items = brainEntries();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP, HANDBOOK] });
  let claimTopBarActions = (): void => {
    throw new Error('the page has not mounted');
  };
  function ClaimingPage() {
    const host = use(AppHeaderHostContext);
    const [claimed, setClaimed] = useState(false);
    claimTopBarActions = () => setClaimed(true);
    useLayoutEffect(() => (claimed ? host?.claimActions() : undefined), [claimed, host]);
    return <div data-testid="page-actions">{host?.actions}</div>;
  }
  const root = createRootRoute({ component: ShellFrame });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: ClaimingPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/roadmap'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const bell = await screen.findByTestId('notification-bell');
  await userEvent.click(bell);
  await waitFor(async () => expect(await entryLabels()).toHaveLength(2));

  act(() => claimTopBarActions());

  expect(await entryLabels()).toHaveLength(2);
  expect(screen.getByTestId('notification-bell')).toBe(bell);
  expect(screen.getByTestId('page-actions').contains(bell)).toBe(false);

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());
  await waitFor(() =>
    expect(
      within(screen.getByTestId('page-actions')).queryByTestId('notification-bell'),
    ).not.toBeNull(),
  );
});

async function pollCounts(): Promise<void> {
  await queryClient.refetchQueries({
    predicate: ({ queryKey }) =>
      queryKey.includes('unread-count') || queryKey.includes('unread-counts'),
  });
  await new Promise<void>((observersNotified) => setTimeout(observersNotified, 0));
}

describe('the unread count poll', () => {
  test('a poll while a read marked here is still on its way shows the counts the server answers, not the counts rewritten here', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [firstRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');
    await userEvent.hover(firstRow);
    await userEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));

    await pollCounts();

    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    releaseMarkRead();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
  });
});
