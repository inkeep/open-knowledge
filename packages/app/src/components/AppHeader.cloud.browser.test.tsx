import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { ShellFrame } from '@/cloud-web/ShellFrame';
import { installShellClients, shellNotificationsSource } from '@/cloud-web/shell-data';
import { emitOpenThread } from '@/comments/thread-bus';
import { AppHeader } from '@/components/AppHeader';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { i18n } from '@/lib/i18n';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import {
  brainWorkspaceOptions,
  markNotificationsRead,
  notificationKeys,
} from '@/notifications/notification-queries';
import {
  BRAIN_ID,
  inboxRow,
  installNotificationsApi,
  threadIdFor,
  unreadNotifications,
  WORKSPACE_ID,
} from '@/notifications/notifications-api.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';

type ControlPlane = { kind: 'none' } | { kind: 'cloud'; links: Record<string, string> };

const cloud = vi.hoisted(() => ({
  fileAccess: null as FileAccess | null,
  searchAvailable: true,
  cloudFolderMirror: false,
  controlPlane: { kind: 'none' } as ControlPlane,
  browserProjectId: null as string | null,
  principal: null as {
    id: string;
    displayName: string;
    displayEmail: string;
    display_name: string;
    display_email: string;
  } | null,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
    principal: cloud.principal,
  }),
}));

vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  return {
    ...actual,
    brainCapabilities: () =>
      cloud.cloudFolderMirror
        ? { ...actual.brainCapabilities(), cloudFolderMirror: true }
        : actual.brainCapabilities(),
    subscribeBrowserBrain: () => () => {},
    getBrowserBrainId: () => cloud.browserProjectId,
    getControlPlane: () => cloud.controlPlane,
    useControlPlane: () => cloud.controlPlane,
    useServerServesSearch: () => cloud.searchAvailable,
  };
});

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>()),
  cloudDesktopHandoffUrl: () =>
    'openknowledge://open?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F11111111-2222-3333-4444-555555555555&path=notes.md',
}));

const syncStatus = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let current: 'connecting' | 'synced' = 'synced';
  return {
    get: () => current,
    set(next: 'connecting' | 'synced') {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('@/presence/use-sync-status', () => ({
  useSyncStatus: () => useSyncExternalStore(syncStatus.subscribe, syncStatus.get),
}));

vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));

vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  docName: 'docs/notes',
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function HeaderProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <FileAccessContext value={cloud.fileAccess}>
          <SingleFileModeProvider>
            <TooltipProvider>{children}</TooltipProvider>
          </SingleFileModeProvider>
        </FileAccessContext>
      </QueryClientProvider>
    </I18nProvider>
  );
}

let runnerUrl: string;

function renderHeader() {
  return render(<AppHeader onOpenSearch={() => {}} />, { wrapper: HeaderProviders });
}

function renderNarrowHeader() {
  return render(
    <div style={{ width: '200px' }}>
      <AppHeader onOpenSearch={() => {}} />
    </div>,
    { wrapper: HeaderProviders },
  );
}

function hostNotifications(unread: number) {
  cloud.controlPlane = {
    kind: 'cloud',
    links: {
      workspaceId: WORKSPACE_ID,
      signOutUrl: `/projects/${BRAIN_ID}/auth/sign-out`,
      loginUrl: `/projects/${BRAIN_ID}/login`,
    },
  };
  cloud.browserProjectId = BRAIN_ID;
  cloud.principal = {
    id: SETTINGS_API_ACCOUNT.userId,
    displayName: 'Sam',
    displayEmail: 'sam@example.com',
    display_name: 'Sam',
    display_email: 'sam@example.com',
  };
  const api = installNotificationsApi();
  api.items = unreadNotifications(unread);
  return api;
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  serveLocalBrainBootstrap();
  runnerUrl = location.href;
});

afterEach(async () => {
  queryClient.clear();
  cleanup();
  cloud.fileAccess = null;
  cloud.searchAvailable = true;
  cloud.cloudFolderMirror = false;
  cloud.controlPlane = { kind: 'none' };
  cloud.browserProjectId = null;
  setBrowserBrainId(null);
  window.history.replaceState({}, '', runnerUrl);
  cloud.principal = null;
  syncStatus.set('synced');
  vi.useRealTimers();
  __resetPaneVisibilityStoreForTests();
  vi.unstubAllGlobals();
});

function waitForEditorWorkspace() {
  const key = brainWorkspaceOptions(SETTINGS_API_ACCOUNT.userId, BRAIN_ID).queryKey;
  return waitFor(() => expect(queryClient.getQueryData(key)).toBe(WORKSPACE_ID));
}

function renderShellHeader(path: string) {
  const api = hostNotifications(1);
  const settings = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme' }],
    brains: [{ brainId: BRAIN_ID, workspaceId: WORKSPACE_ID, name: 'Notes', alias: 'notes' }],
  });
  onTestFinished(() => {
    emitOpenThread(null);
    settings.uninstall();
    switchBrainScope({ brainPath: null });
  });
  const root = createRootRoute({ component: ShellFrame });
  const route = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    component: () => <AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />, { wrapper: HeaderProviders });
  return api;
}

describe('AppHeader in a Cloud brain', () => {
  test('the shell and editor share one workspace unread count on open and live refresh', async () => {
    const api = renderShellHeader('/acme/notes');
    await screen.findByTestId('presence-bar');
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const counted = () => api.countRequests.map((request) => request.workspaceId).sort();
    expect(counted()).toEqual([null, WORKSPACE_ID]);

    const threadId = threadIdFor('new');
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadId },
      count: 2,
      unreadCount: 2,
    });
    api.items.push(...unreadNotifications(1, { workspaceId: 'ws_elsewhere' }));
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(counted()).toEqual([null, null, WORKSPACE_ID, WORKSPACE_ID]);

    act(() => emitOpenThread(threadId));
    await screen.findByRole('button', { name: 'Inbox' });
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await waitFor(() => expect(api.countAnswers.length).toBeGreaterThan(4));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const key = notificationKeys(SETTINGS_API_ACCOUNT.userId).unreadCounts(WORKSPACE_ID);
    expect(queryClient.getQueryData(key)).toEqual({ total: 1, workspace: 0 });
    act(() => emitOpenThread(threadIdFor('when-empty')));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]);
  });

  test('marks an opened thread read when a pending workspace mark-all fails', async () => {
    const accountId = SETTINGS_API_ACCOUNT.userId;
    const key = notificationKeys(accountId).unreadCounts(WORKSPACE_ID);
    const api = renderShellHeader('/acme/notes');
    const threadId = threadIdFor('during-mark-all');
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
    await screen.findByTestId('presence-bar');
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await waitForEditorWorkspace();
    const pending = Promise.withResolvers<void>();
    api.holdMarkRead = () => pending.promise;
    const marking = markNotificationsRead(queryClient, shellNotificationsSource(accountId), {
      workspaceId: WORKSPACE_ID,
    });
    try {
      await waitFor(() =>
        expect(api.markReadBodies).toEqual([{ kind: 'workspace', workspaceId: WORKSPACE_ID }]),
      );
      expect(queryClient.getQueryState(key)).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
        isInvalidated: false,
        data: { workspace: 0 },
      });
      api.holdMarkRead = null;
      act(() => emitOpenThread(threadId));
      await waitFor(() => expect(api.items[0]?.readAt).toEqual(expect.any(String)));
    } finally {
      api.failMarkRead = true;
      pending.resolve();
      await marking;
    }
    await waitFor(() => expect(api.countAnswers.length).toBeGreaterThan(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(queryClient.getQueryData(key)).toEqual({ total: 0, workspace: 0 });
    expect(api.markReadBodies).toEqual([
      { kind: 'workspace', workspaceId: WORKSPACE_ID },
      { kind: 'thread', brainId: BRAIN_ID, threadId },
    ]);
  });

  test.each(['live update', 'background refetch'])(
    'marks a new thread read while a %s refreshes an old zero',
    async (refresh) => {
      const key = notificationKeys(SETTINGS_API_ACCOUNT.userId).unreadCounts(WORKSPACE_ID);
      const api = renderShellHeader('/acme/notes');
      api.items = [];
      await screen.findByTestId('presence-bar');
      await waitFor(() =>
        expect(queryClient.getQueryData(key)).toEqual({ total: 0, workspace: 0 }),
      );
      await waitForEditorWorkspace();
      const threadId = threadIdFor('new');
      api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
      const counts = Promise.withResolvers<void>();
      api.holdCount = () => counts.promise;
      try {
        act(() => {
          if (refresh === 'live update') emitDocumentsChanged(['notifications']);
          else void queryClient.refetchQueries({ queryKey: key });
        });
        await waitFor(() => expect(api.countRequests).toHaveLength(4));
        expect(queryClient.getQueryState(key)).toMatchObject({
          data: { total: 0, workspace: 0 },
          fetchStatus: 'fetching',
          isInvalidated: refresh === 'live update',
        });
        act(() => emitOpenThread(threadId));
        await waitFor(() =>
          expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]),
        );
      } finally {
        counts.resolve();
      }
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(api.items.every((item) => item.readAt !== null)).toBe(true);
    },
  );

  test('without a shell bell an inactive cached zero does not suppress marking a thread read', async () => {
    const accountId = SETTINGS_API_ACCOUNT.userId;
    queryClient.setQueryData(notificationKeys(accountId).unreadCounts(WORKSPACE_ID), {
      total: 0,
      workspace: 0,
    });
    const api = renderShellHeader('/unlisted/notes');
    const threadId = threadIdFor('new');
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
    await screen.findByTestId('presence-bar');
    await waitForEditorWorkspace();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    act(() => emitOpenThread(threadId));
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]),
    );
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  });

  test('a Cloud brain whose server serves search keeps search and settings', () => {
    cloud.searchAvailable = true;

    renderHeader();

    expect(screen.getByRole('button', { name: /^Search/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
  });

  test('a Cloud brain whose server serves no search shows no search button', () => {
    cloud.searchAvailable = false;

    renderHeader();

    expect(screen.queryByRole('button', { name: /^Search/ })).toBeNull();
  });

  test('shows the inbox bell inline in a hosted brain', async () => {
    hostNotifications(3);

    renderHeader();

    expect(await screen.findByRole('button', { name: 'Inbox (3 unread)' })).toBeTruthy();
  });

  test.each([
    { unread: 0, label: 'More actions', badge: null },
    { unread: 1, label: 'More actions (1 unread notification)', badge: '1' },
    { unread: 3, label: 'More actions (3 unread notifications)', badge: '3' },
  ])(
    'a header too narrow for its actions names $unread unread notifications on the overflow trigger',
    async ({ unread, label, badge }) => {
      hostNotifications(unread);
      renderNarrowHeader();

      const trigger = () => screen.getByTestId('header-overflow-actions-trigger');
      await waitFor(() => expect(trigger().getAttribute('aria-label')).toBe(label));
      expect(within(trigger()).queryByTestId('notification-count-badge')?.textContent ?? null).toBe(
        badge,
      );
    },
  );
});

describe('AppHeader in the file view', () => {
  test('a shared file gets the normal header with presence and none of the brain controls', () => {
    cloud.fileAccess = SHARED_FILE;

    renderHeader();

    const header = screen.getByRole('banner', { name: 'Application' });
    expect(within(header).getByTestId('presence-bar')).toBeTruthy();
    expect(within(header).getAllByRole('button', { name: 'Resources' })).toHaveLength(1);
    expect(within(header).queryByRole('button', { name: /^Search/ })).toBeNull();
    expect(within(header).queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  test("a hosted shared file adds presence to the shell's slot and renders the shell's own list for Resources", () => {
    cloud.fileAccess = SHARED_FILE;
    const header = document.createElement('header');
    header.style.cssText = 'display:flex;width:1200px';
    const leading = document.createElement('div');
    const leadingSlot = document.createElement('div');
    const centre = document.createElement('div');
    const centreSlot = document.createElement('span');
    centre.append(centreSlot);
    const trailing = document.createElement('div');
    const trailingSlot = document.createElement('div');
    leading.append(leadingSlot);
    const paneSlot = document.createElement('div');
    trailing.append(trailingSlot, paneSlot);
    header.append(leading, centre, trailing);
    document.body.append(header);
    try {
      render(
        <AppHeaderHostContext
          value={{
            brainName: null,
            slots: {
              header,
              leading,
              leadingSlot,
              centre,
              centreSlot,
              trailing,
              trailingSlot,
              paneSlot,
            },
            onAccountSignOutChange: () => {},
            actions: <button type="button">Resources</button>,
            joinAction: null,
            actionsUnread: 0,
            claimActions: () => () => {},
          }}
        >
          <AppHeader onOpenSearch={() => {}} />
        </AppHeaderHostContext>,
        { wrapper: HeaderProviders },
      );
      expect(within(trailingSlot).getByTestId('presence-bar')).toBeTruthy();
      expect(within(trailingSlot).getAllByRole('button', { name: 'Resources' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: 'Resources' })).toHaveLength(1);
      expect(within(leadingSlot).queryByRole('button', { name: /^Search/ })).toBeNull();
    } finally {
      cleanup();
      header.remove();
    }
  });

  test("the shell's Join workspace follows presence and comes before Open in Desktop and the shell's own actions", async () => {
    hostNotifications(0);
    const header = document.createElement('header');
    header.style.cssText = 'display:flex;width:1200px';
    const leading = document.createElement('div');
    const leadingSlot = document.createElement('div');
    const centre = document.createElement('div');
    const centreSlot = document.createElement('span');
    centre.append(centreSlot);
    const trailing = document.createElement('div');
    const trailingSlot = document.createElement('div');
    leading.append(leadingSlot);
    const paneSlot = document.createElement('div');
    trailing.append(trailingSlot, paneSlot);
    header.append(leading, centre, trailing);
    document.body.append(header);
    try {
      render(
        <AppHeaderHostContext
          value={{
            brainName: null,
            slots: {
              header,
              leading,
              leadingSlot,
              centre,
              centreSlot,
              trailing,
              trailingSlot,
              paneSlot,
            },
            onAccountSignOutChange: () => {},
            actions: <button type="button">Resources</button>,
            joinAction: <button type="button">Join workspace</button>,
            actionsUnread: 0,
            claimActions: () => () => {},
          }}
        >
          <AppHeader onOpenSearch={() => {}} />
        </AppHeaderHostContext>,
        { wrapper: HeaderProviders },
      );
      const bar = within(trailingSlot);
      const presence = bar.getByTestId('presence-bar');
      const join = bar.getByRole('button', { name: 'Join workspace' });
      expect(presence.compareDocumentPosition(join)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      const openInDesktop = await bar.findByRole('link', { name: 'Open in Desktop' });
      const resources = bar.getByRole('button', { name: 'Resources' });
      expect(join.compareDocumentPosition(openInDesktop)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(openInDesktop.compareDocumentPosition(resources)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    } finally {
      cleanup();
      header.remove();
    }
  });

  test("the header unfolds its actions once the shell's Join workspace goes away and the rest fits", async () => {
    hostNotifications(0);
    const header = document.createElement('header');
    header.style.cssText = 'display:flex;width:1200px';
    const leading = document.createElement('div');
    const leadingSlot = document.createElement('div');
    const centre = document.createElement('div');
    const centreSlot = document.createElement('span');
    centre.append(centreSlot);
    const trailing = document.createElement('div');
    const trailingSlot = document.createElement('div');
    leading.append(leadingSlot);
    const paneSlot = document.createElement('div');
    trailing.append(trailingSlot, paneSlot);
    header.append(leading, centre, trailing);
    document.body.append(header);
    const hosted = (joinAction: ReactNode) => (
      <AppHeaderHostContext
        value={{
          brainName: null,
          slots: {
            header,
            leading,
            leadingSlot,
            centre,
            centreSlot,
            trailing,
            trailingSlot,
            paneSlot,
          },
          onAccountSignOutChange: () => {},
          actions: <button type="button">Resources</button>,
          joinAction,
          actionsUnread: 0,
          claimActions: () => () => {},
        }}
      >
        <AppHeader onOpenSearch={() => {}} />
      </AppHeaderHostContext>
    );
    try {
      const view = render(
        hosted(
          <button type="button" style={{ width: 1100 }}>
            Join workspace
          </button>,
        ),
        { wrapper: HeaderProviders },
      );
      await screen.findByTestId('header-overflow-actions-trigger');

      view.rerender(hosted(null));

      await waitFor(() =>
        expect(screen.queryByTestId('header-overflow-actions-trigger')).toBeNull(),
      );
      expect(within(trailingSlot).getByRole('button', { name: 'Resources' })).toBeTruthy();
    } finally {
      cleanup();
      header.remove();
    }
  });

  test("when the shell's actions fold, More actions carries the shell's unread count in its badge and its name", async () => {
    const header = document.createElement('header');
    header.style.cssText = 'display:flex;width:100px';
    const leading = document.createElement('div');
    const leadingSlot = document.createElement('div');
    const centre = document.createElement('div');
    const centreSlot = document.createElement('span');
    centre.append(centreSlot);
    const trailing = document.createElement('div');
    trailing.style.cssText = 'display:flex';
    const trailingSlot = document.createElement('div');
    trailingSlot.style.cssText = 'display:contents';
    leading.append(leadingSlot);
    const paneSlot = document.createElement('div');
    trailing.append(trailingSlot, paneSlot);
    header.append(leading, centre, trailing);
    document.body.append(header);
    try {
      render(
        <AppHeaderHostContext
          value={{
            brainName: null,
            slots: {
              header,
              leading,
              leadingSlot,
              centre,
              centreSlot,
              trailing,
              trailingSlot,
              paneSlot,
            },
            onAccountSignOutChange: () => {},
            actions: <button type="button">Inbox (3 unread)</button>,
            joinAction: null,
            actionsUnread: 3,
            claimActions: () => () => {},
          }}
        >
          <AppHeader onOpenSearch={() => {}} />
        </AppHeaderHostContext>,
        { wrapper: HeaderProviders },
      );
      const moreActions = await screen.findByRole('button', {
        name: 'More actions (3 unread notifications)',
      });
      expect(within(moreActions).getByTestId('notification-count-badge').textContent).toBe('3');
    } finally {
      cleanup();
      header.remove();
    }
  });
});
