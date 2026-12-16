import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  listCommentDrafts,
  openCommentDraftSession,
  saveCommentDraft,
} from '@/comments/comment-draft-repository';
import { acceptInvitation } from '@/components/invitation/invitation-data';
import { LauncherSetupWorkspaceApp } from '@/components/setup/SetupWorkspaceApp';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { joinInvitedWorkspace } from '@/lib/invitations-for-you-actions';
import { rememberLastOpenBrain, rememberLastWorkspace } from '@/lib/last-open-brain';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { routeTree } from '@/routeTree.gen';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { findOpenedBrain } from './opened-brain.test-helper';
import { readShellQuery, shellAccountApi, shellQueries } from './shell-data';

const { signOutBrowser, beginCommentDraftSignOut } = vi.hoisted(() => ({
  signOutBrowser: vi.fn<() => Promise<string | null>>(),
  beginCommentDraftSignOut: vi.fn(),
}));

vi.mock('@/comments/comment-draft-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/comment-draft-lifecycle')>()),
  beginCommentDraftSignOut,
}));

vi.mock('@/components/launcher/web-launcher-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher/web-launcher-data')>()),
  signOutBrowser,
}));

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const HANDBOOK = {
  brainId: 'b0000012-0000-4000-8000-000000000000',
  workspaceId: DOCS.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  installNotificationsApi();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  signOutBrowser.mockReset();
  beginCommentDraftSignOut.mockReset();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function openWorkspaceById(workspaceId: string) {
  return openAddress(`/~/workspaces/${workspaceId}`);
}

function openAddress(address: string) {
  const router = createRouter({
    routeTree,
    context: { clients: clients() },
    history: createMemoryHistory({ initialEntries: [address] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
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

function shownPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>('[data-slot="shell-page"]');
  if (page === null) throw new Error('no page is shown');
  return page;
}

async function landsAt(router: ReturnType<typeof openAddress>, href: string) {
  await waitFor(() => expect(router.state.location.href).toBe(href));
}

async function arriveFromSetup(choose: () => Promise<void>): Promise<string> {
  const runnerUrl = location.href;
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  history.replaceState(history.state, '', '/setup');
  const navigations = recordDocumentNavigations();
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <LauncherSetupWorkspaceApp />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await choose();
  await waitFor(() => expect(navigations.urls()).toHaveLength(1));
  cleanup();
  const arrival = new URL(navigations.urls()[0] ?? '');
  return `${arrival.pathname}${arrival.search}`;
}

async function createPersonalWorkspace() {
  await userEvent.click(await screen.findByTestId('setup-continue'));
  await userEvent.click(await screen.findByTestId('setup-create'));
}

async function joinDocsThroughCompanyAccess() {
  await userEvent.click(await screen.findByRole('button', { name: `Join ${DOCS.name}` }));
  await screen.findByRole('heading', { level: 1, name: `Join ${DOCS.name}` });
  await userEvent.click(screen.getByRole('button', { name: `Join ${DOCS.name}` }));
}

const DOCS_COMPANY_ACCESS = {
  id: DOCS.workspaceId,
  name: DOCS.name,
  alias: DOCS.alias,
  domain: 'example.com',
};

async function acceptDocsInvitation(source: 'email' | 'setup' = 'email', workspaces = [ACME]) {
  const fake = installSettingsApi({
    workspaces,
    invitationsForYou: [
      {
        kind: 'workspace',
        id: 'inv-docs',
        workspaceId: DOCS.workspaceId,
        workspaceAlias: DOCS.alias,
        workspaceName: DOCS.name,
        invitedBy: {
          userId: 'user-inviter',
          name: 'Ada',
          image: null,
          email: 'inviter@example.test',
        },
        email: 'sam@example.com',
        role: 'member',
        status: 'pending',
        acceptedByYou: false,
        workspaceRole: 'member',
        brains: [],
        member: false,
        createdAt: '2026-11-01T12:00:00.000Z',
        expiresAt: '2027-01-01T12:00:00.000Z',
      },
    ],
  });
  installed = fake;
  const accepted =
    source === 'email'
      ? await acceptInvitation(shellAccountApi(SETTINGS_API_ACCOUNT.userId), 'inv-docs')
      : await joinInvitedWorkspace(
          shellAccountApi(SETTINGS_API_ACCOUNT.userId),
          SETTINGS_API_ACCOUNT.userId,
          { id: 'inv-docs', workspaceId: DOCS.workspaceId, workspaceName: DOCS.name },
        );
  if (!accepted.ok) throw new Error('Expected acceptance');
  const applied = fake.workspaces;
  fake.workspaces = applied.filter((workspace) => workspace.id !== DOCS.workspaceId);
  return { fake, applied, href: accepted.href };
}

describe('a workspace opened by its id', () => {
  test.each(['email', 'setup'] as const)(
    'waits after accepting an invitation from %s with no brain deliveries until membership appears',
    async (source) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { fake, applied, href } = await acceptDocsInvitation(source);
      const router = openAddress(href);

      await screen.findByRole('heading', { name: 'Your workspace access is being applied' });
      expect(screen.queryByRole('heading', { name: "This page isn't available" })).toBeNull();
      expect(within(shownPage()).queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(within(shownPage()).getByRole('status').textContent).toContain(
        'Your invitation was accepted.',
      );
      fake.workspaces = applied;
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      await landsAt(router, '/docs');
    },
  );

  test('bounds the wait and retries access without accepting again', async () => {
    vi.useFakeTimers();
    const { fake, applied, href } = await acceptDocsInvitation();
    const router = openAddress(href);
    await vi.waitFor(() =>
      expect(
        screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
      ).toBeTruthy(),
    );

    const initialReads = fake.requests.filter(
      (request) => request.operation === 'workspaces.list',
    ).length;
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(
      fake.requests.filter((request) => request.operation === 'workspaces.list').length,
    ).toBeGreaterThan(initialReads);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(
      screen.getByRole('heading', { name: "Your workspace access isn't ready yet" }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe('/acme');
    const reads = fake.requests.filter((request) => request.operation === 'workspaces.list').length;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fake.requests.filter((request) => request.operation === 'workspaces.list')).toHaveLength(
      reads,
    );

    fake.workspaces = applied;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(router.state.location.href).toBe('/docs'));
    expect(
      fake.requests.filter((request) => request.operation === 'me.invitations.accept'),
    ).toHaveLength(1);
  });

  test.each(['timeout', 'failed poll'] as const)(
    'Go to account keeps keyboard focus when Try again appears after a %s',
    async (trigger) => {
      vi.useFakeTimers();
      const { fake, href } = await acceptDocsInvitation('email', []);
      openAddress(href);
      await vi.waitFor(() =>
        expect(screen.getByRole('link', { name: 'Go to account' })).toBeTruthy(),
      );
      const exit = screen.getByRole('link', { name: 'Go to account' });
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      exit.focus();
      expect(document.activeElement).toBe(exit);

      if (trigger === 'timeout') await act(() => vi.advanceTimersByTimeAsync(30_000));
      else {
        fake.failNext('workspaces.list', { status: 503 });
        fake.failNext('workspaces.list', { status: 503 });
        await act(() => vi.advanceTimersByTimeAsync(2_000));
        await act(() => vi.advanceTimersByTimeAsync(1_000));
      }

      await vi.waitFor(() =>
        expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy(),
      );
      expect(document.activeElement).toBe(exit);
      expect(screen.getByRole('link', { name: 'Go to account' })).toBe(exit);
    },
  );

  test('retry keeps keyboard focus through pending, waiting and a later read failure', async () => {
    vi.useFakeTimers();
    const { fake, href } = await acceptDocsInvitation();
    openAddress(href);
    await vi.waitFor(() =>
      expect(
        screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
      ).toBeTruthy(),
    );
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    const retry = screen.getByRole('button', { name: 'Try again' });
    const held = fake.hold('workspaces.list');
    onTestFinished(() => held.release());
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await held.reached;
    expect(document.activeElement).toBe(retry);
    await vi.waitFor(() => expect(retry.getAttribute('aria-busy')).toBe('true'));
    expect(retry.isConnected).toBe(true);
    held.release();
    await vi.waitFor(() => expect(retry.getAttribute('aria-busy')).toBe('false'));
    expect(document.activeElement).toBe(retry);
    expect(
      screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
    ).toBeTruthy();
    fake.failNext('workspaces.list', { status: 503 });
    fake.failNext('workspaces.list', { status: 503 });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await vi.waitFor(() =>
      expect(
        screen.getByRole('heading', { name: "Your workspaces couldn't be loaded." }),
      ).toBeTruthy(),
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBe(retry);
    expect(document.activeElement).toBe(retry);
  });

  test.each([false, true])(
    'an invitee with no workspace can leave without creating one after expiry=%s',
    async (expired) => {
      vi.useFakeTimers();
      const { href } = await acceptDocsInvitation('email', []);
      const router = openAddress(href);
      await vi.waitFor(() =>
        expect(
          screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
        ).toBeTruthy(),
      );
      if (expired) await act(() => vi.advanceTimersByTimeAsync(30_000));
      await vi.waitFor(() =>
        expect(screen.getByRole('link', { name: 'Go to account' })).toBeTruthy(),
      );
      const exit = screen.getByRole('link', { name: 'Go to account' });
      expect(exit.getAttribute('href')).toBe('/~/account');
      expect(screen.queryByRole('link', { name: 'Set up a workspace' })).toBeNull();
      await userEvent.click(exit);
      await vi.waitFor(() => expect(router.state.location.pathname).toBe('/~/account'));
      expect(
        screen.getByRole('heading', { name: 'Appearance and editing', level: 1 }),
      ).toBeTruthy();
    },
  );

  test.each(['poll', 'retry'] as const)(
    'a failed %s shows and logs the workspace read failure, then recovers',
    async (source) => {
      vi.useFakeTimers();
      const warning = vi.spyOn(console, 'warn');
      onTestFinished(() => warning.mockRestore());
      const { fake, applied, href } = await acceptDocsInvitation();
      const router = openAddress(href);
      await vi.waitFor(() =>
        expect(
          screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
        ).toBeTruthy(),
      );
      const region = within(shownPage()).getByRole('status');
      if (source === 'retry') await act(() => vi.advanceTimersByTimeAsync(30_000));
      fake.failNext('workspaces.list', { status: 503 });
      fake.failNext('workspaces.list', { status: 503 });
      const retry = screen.queryByRole('button', { name: 'Try again' });
      if (source === 'retry') {
        if (retry === null) throw new Error('Expected retry after timeout');
        retry.focus();
        await userEvent.keyboard('{Enter}');
      } else await act(() => vi.advanceTimersByTimeAsync(2_000));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      await vi.waitFor(() =>
        expect(
          screen.getByRole('heading', { name: "Your workspaces couldn't be loaded." }),
        ).toBeTruthy(),
      );
      expect(structuredConsoleLines(warning)).toContainEqual(
        expect.objectContaining({
          event: 'workspace-arrival-read-failed',
          read: 'workspaces',
          status: 503,
        }),
      );
      expect(
        screen.queryByRole('heading', { name: 'Your workspace access is being applied' }),
      ).toBeNull();
      expect(shownPage().textContent).toContain(
        "Your invitation was accepted, but your workspace list couldn't be loaded. Try again.",
      );
      expect(within(shownPage()).getByRole('status')).toBe(region);
      expect(within(shownPage()).queryByRole('alert')).toBeNull();
      expect(
        within(region).getByRole('heading', { name: "Your workspaces couldn't be loaded." }),
      ).toBeTruthy();
      expect(region.textContent).toContain(
        "Your invitation was accepted, but your workspace list couldn't be loaded. Try again.",
      );
      if (source === 'retry') {
        expect(screen.getByRole('button', { name: 'Try again' })).toBe(retry);
        expect(document.activeElement).toBe(retry);
      }
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await vi.waitFor(() =>
        expect(
          screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
        ).toBeTruthy(),
      );
      fake.workspaces = applied;
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      await vi.waitFor(() => expect(router.state.location.href).toBe('/docs'));
    },
  );

  test('the waiting and timeout headings share one persistent live region', async () => {
    vi.useFakeTimers();
    const { href } = await acceptDocsInvitation();
    openAddress(href);
    await vi.waitFor(() =>
      expect(
        screen.getByRole('heading', { name: 'Your workspace access is being applied' }),
      ).toBeTruthy(),
    );
    const region = within(shownPage()).getByRole('status');
    expect(within(shownPage()).queryByRole('alert')).toBeNull();
    expect(within(region).queryByRole('link')).toBeNull();
    expect(within(region).queryByRole('button')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(within(shownPage()).getByRole('status')).toBe(region);
    expect(
      region.contains(
        screen.getByRole('heading', { name: "Your workspace access isn't ready yet" }),
      ),
    ).toBe(true);
    expect(region.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    expect(within(shownPage()).queryByRole('alert')).toBeNull();
    expect(within(region).queryByRole('button')).toBeNull();
    expect(within(region).queryByRole('link')).toBeNull();
  });

  test('going Home while access is pending prevents a late membership from navigating away', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { fake, applied, href } = await acceptDocsInvitation();
    const router = openAddress(href);
    await screen.findByRole('heading', { name: 'Your workspace access is being applied' });
    await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }));
    await landsAt(router, '/acme');
    fake.workspaces = applied;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(router.state.location.href).toBe('/acme');
  });

  test("lands on that workspace's Home when nothing was opened there", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    const router = openWorkspaceById(DOCS.workspaceId);
    await landsAt(router, '/docs');
  });

  test('lands on the brain last opened there, as a switch does, and opens it', async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [HANDBOOK] });
    rememberLastOpenBrain(
      { accountId: SETTINGS_API_ACCOUNT.userId, workspaceId: DOCS.workspaceId },
      HANDBOOK.brainId,
    );
    const router = openWorkspaceById(DOCS.workspaceId);
    await landsAt(router, '/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
  });

  test("lands on that workspace's Home when its brain list can't be read", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [HANDBOOK] });
    installed.failNext('brains.list', { status: 500 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const router = openWorkspaceById(DOCS.workspaceId);
    await landsAt(router, '/docs');
    expect(
      installed.requests.find((request) => request.operation === 'brains.list')?.params.workspaceId,
    ).toBe(DOCS.workspaceId);
  });

  test.each([
    { address: '/~/workspaces/ws_elsewhere', routeId: '/~/workspaces/$workspaceId' },
    {
      address: '/~/workspaces/ws_elsewhere/settings/members',
      routeId: '/~/workspaces/$workspaceId_/settings/$section',
    },
  ])(
    "an id that is not one of theirs shows This page isn't available at $address",
    async ({ address, routeId }) => {
      installed = installSettingsApi({ workspaces: [ACME, DOCS] });
      rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, DOCS.workspaceId);
      const router = openAddress(address);
      await screen.findByRole('heading', { name: "This page isn't available" });
      expect(router.state.location.href).toBe(address);
      expect(router.state.matches.at(-1)?.routeId).toBe(routeId);
      const page = shownPage();
      await waitFor(() =>
        expect(within(page).getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe(
          '/docs',
        ),
      );
      expect(page.textContent).toContain("You're signed in as sam@example.com");
      expect(within(page).getByRole('button', { name: 'Switch account' })).toBeTruthy();
      expect(within(page).queryByRole('button', { name: 'Report a problem' })).toBeNull();
      expect(page.textContent).not.toContain('ws_elsewhere');
    },
  );

  test.each([
    '/~/workspaces/ws_elsewhere',
    '/~/workspaces/ws_elsewhere/settings/members',
    '/~/workspaces/ws_elsewhere/settings/billing',
  ])(
    'Switch account at %s signs out, then logs in and comes back to the same address',
    async (address) => {
      installed = installSettingsApi({ workspaces: [ACME] });
      signOutBrowser.mockResolvedValue('/');
      const navigations = recordDocumentNavigations();
      openAddress(address);
      await screen.findByRole('heading', { name: "This page isn't available" });
      await userEvent.click(within(shownPage()).getByRole('button', { name: 'Switch account' }));
      await waitFor(() => expect(navigations.urls()).toHaveLength(1));
      expect(signOutBrowser).toHaveBeenCalledTimes(1);
      const target = new URL(navigations.urls()[0] ?? '');
      expect(target.pathname).toBe('/welcome');
      expect(target.searchParams.get('mode')).toBe('login');
      expect(target.searchParams.get('switchAccount')).toBe('true');
      expect(target.searchParams.get('next')).toBe(address);
    },
  );

  test("Switch account deletes the signed-in account's comment drafts before log-in and keeps another account's", async () => {
    const workspaceId = crypto.randomUUID();
    const scopeOf = (principalId: string) => ({
      backendId: window.location.origin,
      brainKey: workspaceId,
      principalId,
    });
    const bodies = async (principalId: string) =>
      (await listCommentDrafts(await openCommentDraftSession(scopeOf(principalId)))).map(
        (record) => record.value.body,
      );
    const other = 'account-elsewhere';
    for (const principalId of [SETTINGS_API_ACCOUNT.userId, other]) {
      const session = await openCommentDraftSession(scopeOf(principalId));
      await saveCommentDraft(
        session,
        {
          id: crypto.randomUUID(),
          kind: 'reply',
          docId: 'doc-id',
          threadId: 'thread',
          value: { body: `draft of ${principalId}`, mentions: [] },
        },
        null,
      );
    }
    installed = installSettingsApi({ workspaces: [ACME] });
    signOutBrowser.mockResolvedValue('/');
    const navigations = recordDocumentNavigations();
    openAddress('/~/workspaces/ws_elsewhere/settings/members');
    await screen.findByRole('heading', { name: "This page isn't available" });
    await userEvent.click(within(shownPage()).getByRole('button', { name: 'Switch account' }));
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(beginCommentDraftSignOut).toHaveBeenCalledOnce();
    expect(await bodies(SETTINGS_API_ACCOUNT.userId)).toEqual([]);
    expect(await bodies(other)).toEqual([`draft of ${other}`]);
  });

  test('an account with no workspace keeps Set up a workspace beside Switch account', async () => {
    installed = installSettingsApi({ workspaces: [] });
    openAddress('/~/workspaces/ws_elsewhere/settings/members');
    await screen.findByRole('heading', { name: "This page isn't available" });
    const page = shownPage();
    await waitFor(() =>
      expect(within(page).getByRole('link', { name: 'Set up a workspace' })).toBeTruthy(),
    );
    expect(page.textContent).toContain("You're signed in as sam@example.com");
    expect(within(page).getByRole('button', { name: 'Switch account' })).toBeTruthy();
  });

  test('a sign-out that does not finish stays on the page and says so', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    signOutBrowser.mockResolvedValue(null);
    const navigations = recordDocumentNavigations();
    const router = openAddress('/~/workspaces/ws_elsewhere/settings/members');
    await screen.findByRole('heading', { name: "This page isn't available" });
    const button = within(shownPage()).getByRole('button', { name: 'Switch account' });
    await userEvent.click(button);
    expect((await within(shownPage()).findByRole('alert')).textContent).toBe(
      'Sign-out did not finish. Try again.',
    );
    expect(navigations.urls()).toEqual([]);
    expect(router.state.location.href).toBe('/~/workspaces/ws_elsewhere/settings/members');
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
  });

  test('Switch account stays busy from the click until the page leaves', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    const answer = Promise.withResolvers<string | null>();
    signOutBrowser.mockReturnValue(answer.promise);
    const navigations = recordDocumentNavigations();
    openAddress('/~/workspaces/ws_elsewhere');
    await screen.findByRole('heading', { name: "This page isn't available" });
    const button = within(shownPage()).getByRole('button', { name: 'Switch account' });
    await userEvent.click(button);

    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(within(shownPage()).queryByRole('alert')).toBeNull();
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(signOutBrowser).toHaveBeenCalledTimes(1);
    answer.resolve('/');
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(signOutBrowser).toHaveBeenCalledTimes(1);
  });

  test('reads their workspaces afresh, so a workspace joined since the last read opens', async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    const all = installed.workspaces;
    installed.workspaces = all.filter((entry) => entry.id !== DOCS.workspaceId);
    await readShellQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces());
    installed.workspaces = all;
    const router = openWorkspaceById(DOCS.workspaceId);
    await landsAt(router, '/docs');
  });
});

describe('a workspace reached from setup', () => {
  test.each([
    {
      how: 'a new personal workspace whose ownership',
      companyWorkspaces: [],
      choose: createPersonalWorkspace,
      said: 'Your workspace was created.',
      home: '/sam-1',
    },
    {
      how: 'a company workspace whose member grant',
      companyWorkspaces: [DOCS_COMPANY_ACCESS],
      choose: joinDocsThroughCompanyAccess,
      said: 'You joined the workspace.',
      home: '/docs',
    },
  ])(
    '$how is still being applied waits, then opens',
    async ({ companyWorkspaces, choose, said, home }) => {
      const fake = installSettingsApi({
        workspaces: [],
        companyWorkspaces,
        memberGrants: 'pending',
      });
      installed = fake;
      const arrival = await arriveFromSetup(choose);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const router = openAddress(arrival);

      await waitFor(() =>
        expect(
          within(shownPage())
            .queryAllByRole('heading')
            .map((heading) => heading.textContent),
        ).toEqual(['Your workspace access is being applied']),
      );
      expect(within(shownPage()).getByRole('status').textContent).toContain(said);
      await vi.waitFor(() =>
        expect(screen.getByRole('link', { name: 'Go to account' }).getAttribute('href')).toBe(
          '/~/account',
        ),
      );
      expect(screen.queryByRole('link', { name: 'Set up a workspace' })).toBeNull();
      fake.applyMemberGrants();
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      await landsAt(router, home);
    },
  );

  test.each([
    {
      how: 'a new personal workspace',
      companyWorkspaces: [],
      choose: createPersonalWorkspace,
      home: '/sam-1',
    },
    {
      how: 'a company workspace',
      companyWorkspaces: [DOCS_COMPANY_ACCESS],
      choose: joinDocsThroughCompanyAccess,
      home: '/docs',
    },
  ])(
    '$how whose access applied at once opens straight away',
    async ({ companyWorkspaces, choose, home }) => {
      installed = installSettingsApi({ workspaces: [], companyWorkspaces });
      const router = openAddress(await arriveFromSetup(choose));
      await landsAt(router, home);
    },
  );
});

describe("a workspace's settings opened by its id", () => {
  test.each([
    { section: 'members', lands: '/docs/~/settings/members' },
    { section: 'storage', lands: '/docs/~/settings/storage' },
    { section: 'no-such-section', lands: '/docs/~/settings/general' },
  ])('$section lands on $lands', async ({ section, lands }) => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    const router = openAddress(`/~/workspaces/${DOCS.workspaceId}/settings/${section}`);
    await landsAt(router, lands);
  });

  test('an ended session goes to log-in and back to the same settings address', async () => {
    installed = installSettingsApi({ account: null, workspaces: [ACME] });
    const navigations = recordDocumentNavigations();
    openAddress('/~/workspaces/ws_acme/settings/members');
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('next')).toBe('/~/workspaces/ws_acme/settings/members');
  });
});

describe('a workspace opened by its id when it cannot decide', () => {
  test.each([
    { address: '/~/workspaces/ws_acme', next: '/~/workspaces/ws_acme' },
    {
      address: '/~/workspaces/ws_acme?arrival=created',
      next: '/~/workspaces/ws_acme?arrival=created',
    },
    {
      address: '/~/workspaces/ws_acme?arrival=joined',
      next: '/~/workspaces/ws_acme?arrival=joined',
    },
    {
      address: '/~/workspaces/ws_acme?arrival=invited',
      next: '/~/workspaces/ws_acme?arrival=invited',
    },
    {
      address: '/~/workspaces/ws_acme?invitationAccepted=true',
      next: '/~/workspaces/ws_acme?arrival=invited',
    },
  ])('an ended session at $address goes to log-in and back to $next', async ({ address, next }) => {
    installed = installSettingsApi({ account: null, workspaces: [ACME] });
    const navigations = recordDocumentNavigations();
    openAddress(address);
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('mode')).toBe('login');
    expect(target.searchParams.get('next')).toBe(next);
  });

  test('a failed workspaces read shows the failure page, and Try again lands', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    onTestFinished(forgetCloudReporter);
    const router = openWorkspaceById(ACME.workspaceId);
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const page = shownPage();
    expect(within(page).getByRole('button', { name: 'Report a problem' })).toBeDefined();
    await userEvent.click(within(page).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/acme');
  });
});
