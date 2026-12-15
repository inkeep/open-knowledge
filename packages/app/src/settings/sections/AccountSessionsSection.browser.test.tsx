import { DESKTOP_CLIENT_ID } from '@inkeep/openknowledge-core/cloud-constants';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { ShellRouterContext } from '@/cloud-web/router-context';
import type { AccountSession } from '@/lib/data/session-actions';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { SessionListIncomplete } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import { AccountSessionsSection } from './AccountSessionsSection';

const BROWSER: AccountSession = {
  kind: 'browser',
  id: 'browser-synthetic',
  current: false,
  createdAt: '2026-11-10T16:30:00.000Z',
  lastActiveAt: '2026-11-14T16:30:00.000Z',
  expiresAt: '2026-12-12T16:30:00.000Z',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36',
};

const APP: AccountSession = {
  kind: 'app',
  id: 'app-synthetic',
  current: false,
  createdAt: '2026-11-12T16:30:00.000Z',
  lastActiveAt: '2026-11-12T16:30:00.000Z',
  expiresAt: '2026-12-12T16:30:00.000Z',
  clientId: 'synthetic-app',
  name: 'Notebook',
  icon: null,
  trust: 'unverified',
};

const SECOND_APP_SIGN_IN: AccountSession = {
  ...APP,
  id: 'second-sign-in',
};

const THIS_DESKTOP_SESSION = {
  ...APP,
  current: true,
  clientId: DESKTOP_CLIENT_ID,
  name: 'OpenKnowledge Desktop',
  trust: 'first_party',
} satisfies AccountSession;

type SessionRouteContext = Pick<ShellRouterContext, 'windowKind'>;

function mountSessions(items: AccountSession[] = [APP], context: SessionRouteContext = {}) {
  const routeTree = createRootRouteWithContext<SessionRouteContext>()({
    component: () => <AccountSessionsSection accountId={SETTINGS_API_ACCOUNT.userId} />,
  });
  const router = createRouter({
    routeTree,
    context,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return mountSettingsSection(() => <RouterProvider router={router} />, {
    sessions: { items, nextCursor: null },
  });
}

async function confirmSignOut(name: string) {
  await userEvent.click(
    await screen.findByRole('button', { name: `Sign out ${name}`, exact: true }),
  );
  const dialog = await screen.findByRole('alertdialog', { name: `Sign out ${name}?` });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out', exact: true }));
}

describe('account sessions', () => {
  test('lists every page of sessions, past the first', async () => {
    const apps = Array.from({ length: 130 }, (_, index): AccountSession => {
      const number = String(index).padStart(3, '0');
      return {
        ...APP,
        id: `app-${number}`,
        clientId: `synthetic-app-${number}`,
        name: `App ${number}`,
      };
    });
    const { fake } = mountSessions(apps);

    expect(await screen.findByRole('button', { name: 'Sign out App 129' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeVisible();
    expect(
      fake.requests.filter((request) => request.operation === 'me.sessions.list'),
    ).toHaveLength(2);
  });

  function manyApps(count: number) {
    return Array.from({ length: count }, (_, index): AccountSession => {
      const number = String(index).padStart(3, '0');
      return {
        ...APP,
        id: `app-${number}`,
        clientId: `synthetic-app-${number}`,
        name: `App ${number}`,
      };
    });
  }

  function failLaterPages(times: () => boolean) {
    const laterPageRequests: string[] = [];
    routePublicApiRequests(window, async (_scope, url, init) => {
      const address = new URL(url, location.origin);
      if (address.pathname === '/v1/me/sessions' && address.searchParams.has('cursor')) {
        laterPageRequests.push(address.search);
        if (times())
          return Response.json(
            { defined: true, code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
            { status: 503 },
          );
      }
      return fetch(url, init);
    });
    return laterPageRequests;
  }

  test('retries a later page that failed once, and lists every session without asking', async () => {
    let failures = 1;
    mountSessions(manyApps(130));
    const laterPageRequests = failLaterPages(() => failures-- > 0);

    expect(
      await screen.findByRole('button', { name: 'Sign out App 129' }, { timeout: 5_000 }),
    ).toBeVisible();
    expect(laterPageRequests).toHaveLength(2);
    expect(screen.queryByText(/Only some of your sessions loaded/)).toBeNull();
  });

  test('keeps the sessions it read when a later page keeps failing, records the failure, holds sign-out of other sessions, and Try again reads them all with focus on the list', async () => {
    let failing = true;
    const { queries } = mountSessions(manyApps(130));
    failLaterPages(() => failing);

    const notice = await screen.findByText(
      'Only some of your sessions loaded. Load them all to sign out other sessions.',
      undefined,
      { timeout: 5_000 },
    );
    expect(notice).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Sign out App 129' })).toBeNull();
    expect(screen.queryByText("Couldn't load sessions.")).toBeNull();
    expect(
      queries.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions())?.error,
    ).toBeInstanceOf(SessionListIncomplete);

    failing = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Sign out App 129' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeEnabled();
    expect(screen.queryByText(/Only some of your sessions loaded/)).toBeNull();
    await expect.poll(() => document.activeElement?.tagName).toMatch(/^H[1-6]$/);
  });

  test('signs out this session through the desktop bridge', async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        signOutPending: () => ({ pending: 0, uploading: 0, online: true }),
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
      },
    });
    mountSessions([THIS_DESKTOP_SESSION], { windowKind: 'main' });
    isolateBroadcastChannels();
    const navigations = catchPageNavigations();
    const routed = globalThis.fetch;
    const browserSignOutRequests: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.pathname !== '/auth/sign-out') return routed(input, init);
      browserSignOutRequests.push(url.pathname);
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Sign out OpenKnowledge Desktop, this session' }),
    );

    await waitFor(() => {
      expect(browserSignOutRequests).toEqual([]);
      expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']);
    });
    expect(standIn.requests.signOut).toEqual([{ pending: 'keep' }]);
  });

  test('Escape from the upload warning returns focus to Sign out on this session', async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { signOutPending: () => ({ pending: 1, uploading: 1, online: true }) },
    });
    mountSessions([THIS_DESKTOP_SESSION], { windowKind: 'main' });
    const trigger = await screen.findByRole('button', {
      name: 'Sign out OpenKnowledge Desktop, this session',
    });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', {
      name: "Some files haven't finished uploading",
    });
    const keep = within(dialog).getByRole('button', { name: 'Keep for next time' });
    await expect.poll(() => document.activeElement).toBe(keep);

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await expect.poll(() => document.activeElement).toBe(trigger);
    expect(standIn.requests.signOut).toEqual([]);
  });

  test('signs out an app, removes its row and announces success', async () => {
    mountSessions();
    await confirmSignOut('Notebook');
    await waitFor(() => {
      const toast = screen.getByText('Signed out');
      expect(toast.closest('[aria-live="polite"]')).not.toBeNull();
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull(),
    );
  });
  test('returns keyboard focus to the session action when cancelling', async () => {
    mountSessions();
    const trigger = await screen.findByRole('button', { name: 'Sign out Notebook' });
    await userEvent.tab();
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', { name: 'Sign out Notebook?' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  test('groups apps by client id and browsers by derived name, keeping this session first', async () => {
    mountSessions([
      { ...APP, id: 'app-one-a', clientId: 'app-one', name: 'Shared name' },
      { ...APP, id: 'app-one-b', clientId: 'app-one', name: 'Shared name' },
      { ...APP, id: 'app-two', clientId: 'app-two', name: 'Shared name' },
      BROWSER,
      {
        ...BROWSER,
        id: 'browser-second',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
      },
      { ...BROWSER, id: 'browser-current', current: true },
      { ...BROWSER, id: 'browser-unknown-a', userAgent: null },
      {
        ...BROWSER,
        id: 'browser-unknown-b',
        userAgent: 'synthetic unknown',
      },
    ]);
    await screen.findByRole('button', { name: 'Sign out Chrome on macOS, this session' });
    const region = screen.getByRole('region', { name: 'Sessions' });
    expect(within(region).getAllByRole('button')[0]).toHaveAccessibleName(
      'Sign out Chrome on macOS, this session',
    );
    expect(within(region).getByText('This session')).toBeVisible();
    expect(
      within(region).getAllByRole('button', { name: 'Sign out Shared name', exact: true }),
    ).toHaveLength(2);
    expect(
      within(region).getAllByRole('button', { name: 'Sign out Chrome on macOS', exact: true }),
    ).toHaveLength(1);
    expect(
      within(region).getAllByRole('button', { name: 'Sign out Browser', exact: true }),
    ).toHaveLength(1);
  });

  test.each(
    [
      {
        session: BROWSER,
        name: 'Chrome on macOS',
        description: "You'll need to sign in again in that browser.",
      },
      {
        session: { ...APP, clientId: 'ok-cli', name: 'CLI name' },
        name: 'CLI name',
        description: "You'll need to sign in again from the CLI.",
      },
      {
        session: { ...APP, clientId: 'ok-desktop', name: 'Desktop name' },
        name: 'Desktop name',
        description: "You'll need to sign in again in OpenKnowledge Desktop.",
      },
      {
        session: { ...APP, name: 'OpenKnowledge Desktop' },
        name: 'OpenKnowledge Desktop',
        description: 'That OpenKnowledge Desktop session will be signed out.',
      },
      {
        session: { ...APP, name: null },
        name: 'Unnamed app',
        description: 'That Unnamed app session will be signed out.',
      },
    ].flatMap((entry) => [1, 2].map((count) => ({ ...entry, count }))),
  )(
    'describes signing out $count $name sign-ins by kind and client id',
    async ({ session, name, description, count }) => {
      mountSessions(
        Array.from({ length: count }, (_, index) => ({
          ...session,
          id: `session-${index}`,
          sessionId: `session-${index}`,
        })),
      );
      await userEvent.click(
        await screen.findByRole('button', { name: `Sign out ${name}`, exact: true }),
      );
      const dialog = await screen.findByRole('alertdialog', { name: `Sign out ${name}?` });
      expect(dialog).toHaveAccessibleDescription(
        count === 1
          ? description
          : `This signs out all 2 ${name} sign-ins.${session.kind === 'browser' ? ' They may be on different devices.' : session.clientId === 'ok-cli' || session.clientId === 'ok-desktop' ? ` ${description}` : ''}`,
      );
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    },
  );

  test.each([
    { session: BROWSER, label: 'Chrome on macOS' },
    { session: APP, label: 'Notebook' },
    { session: { ...APP, clientId: 'https://notes.example/client.json' }, label: 'Notebook' },
    {
      session: { ...APP, trust: 'verified_domain' as const, clientId: 'not a URL' },
      label: 'Notebook',
    },
    {
      session: { ...APP, trust: 'verified_domain' as const, clientId: 'data:application/json,{}' },
      label: 'Notebook',
    },
    { session: { ...APP, name: 'OpenKnowledge Desktop' }, label: 'OpenKnowledge Desktop' },
    {
      session: {
        ...APP,
        name: 'OpenKnowledge Desktop',
        trust: 'verified_domain' as const,
        clientId: 'https://lookalike.example/client.json',
      },
      label: 'OpenKnowledge Desktop',
    },
    {
      session: {
        ...APP,
        trust: 'verified_domain' as const,
        clientId: 'https://notes.example/oauth/client.json',
      },
      label: 'Notebook',
    },
    {
      session: {
        ...APP,
        trust: 'verified_domain' as const,
        clientId: 'https://claude.ai.example/client.json',
      },
      label: 'Notebook',
    },
    {
      session: {
        ...APP,
        trust: 'verified_domain' as const,
        clientId: 'https://apps.chatgpt.com/client.json',
      },
      label: 'Notebook',
    },
    {
      session: { ...APP, clientId: 'https://claude.ai/oauth/claude-code-client-metadata' },
      label: 'Notebook',
    },
  ])(
    'leaves $label unmarked when it is not a built-in or listed app',
    async ({ session, label }) => {
      mountSessions([
        session,
        {
          ...APP,
          id: 'official-control',
          clientId: 'ok-cli',
          name: 'OpenKnowledge CLI',
          trust: 'first_party',
        },
      ]);
      expect(
        await screen.findByRole('button', { name: `Sign out ${label}`, exact: true }),
      ).toBeVisible();
      expect(screen.getAllByRole('img')).toHaveLength(1);
      expect(screen.getByRole('img', { name: 'Official OpenKnowledge app' })).toBeVisible();
    },
  );

  test.each(['ok-desktop', 'ok-cli'])(
    'identifies %s as official with a named mark and a hover and keyboard tooltip',
    async (clientId) => {
      mountSessions([{ ...APP, clientId, name: 'Built-in app', trust: 'first_party' }]);
      const action = await screen.findByRole('button', {
        name: 'Sign out Built-in app',
        exact: true,
      });
      const mark = screen.getByRole('img', { name: 'Official OpenKnowledge app' });
      expect(mark).toBeVisible();
      await userEvent.hover(mark);
      expect(await screen.findByText('Official OpenKnowledge app')).toBeVisible();
      await userEvent.unhover(mark);
      await waitFor(() => expect(screen.queryByText('Official OpenKnowledge app')).toBeNull());
      await userEvent.tab();
      expect(document.activeElement).toBe(mark);
      expect(await screen.findByText('Official OpenKnowledge app')).toBeVisible();
      expect(mark).toHaveAccessibleName('Official OpenKnowledge app');
      expect(mark).not.toHaveAccessibleDescription();
      await userEvent.tab();
      expect(document.activeElement).toBe(action);
    },
  );

  test.each([
    { clientId: 'https://claude.ai/oauth/claude-code-client-metadata', hostname: 'claude.ai' },
    { clientId: 'https://chatgpt.com/oauth/codex/client.json', hostname: 'chatgpt.com' },
  ])(
    'marks a listed app by $hostname with a named mark and focus tooltip',
    async ({ clientId, hostname }) => {
      mountSessions([{ ...APP, clientId, trust: 'verified_domain' }]);
      const action = await screen.findByRole('button', { name: 'Sign out Notebook' });
      const mark = screen.getByRole('img', { name: `By ${hostname}` });
      await userEvent.tab();
      expect(document.activeElement).toBe(mark);
      expect(await screen.findByText(`By ${hostname}`)).toBeVisible();
      expect(mark).toHaveAccessibleName(`By ${hostname}`);
      expect(mark).not.toHaveAccessibleDescription();
      await userEvent.tab();
      expect(document.activeElement).toBe(action);
    },
  );

  test('keeps the session and shows the agreed failure when sign-out is refused', async () => {
    const { fake } = mountSessions();
    fake.failNext('me.sessions.end', { status: 409 });
    await confirmSignOut('Notebook');
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    expect(screen.getByRole('button', { name: 'Sign out Notebook', hidden: true })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  });

  test.each([true, false])(
    'repeats a lost sign-out request and accepts the answer (first applied: %s)',
    async (applied) => {
      const { fake } = mountSessions();
      await screen.findByRole('button', { name: 'Sign out Notebook' });
      fake.failNext('me.sessions.end', { answer: 'none', applied });
      const beforeReads = fake.requests.filter(
        (request) => request.operation === 'me.sessions.list',
      ).length;
      await confirmSignOut('Notebook');
      await screen.findByText('Signed out');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
      expect(fake.sessions.items).toEqual([]);
      expect(
        fake.requests.filter((request) => request.operation === 'me.sessions.end'),
      ).toHaveLength(2);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Sessions' })),
      );
      expect(
        fake.requests.filter((request) => request.operation === 'me.sessions.list').length,
      ).toBeGreaterThan(beforeReads);
    },
  );

  test('orders groups by last use and describes activity without sign-in dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 19, 12));
    const at = (year: number, month: number, day: number) =>
      new Date(year, month - 1, day, 10).toISOString();
    mountSessions([
      { ...APP, id: 'older-in-group', lastActiveAt: at(2026, 10, 1) },
      {
        ...APP,
        id: 'last-year',
        clientId: 'last-year',
        name: 'Last year',
        lastActiveAt: at(2025, 12, 31),
      },
      { ...BROWSER, current: true, lastActiveAt: at(2025, 1, 1) },
      { ...APP, id: 'today', lastActiveAt: at(2026, 11, 19) },
      {
        ...APP,
        id: 'yesterday',
        clientId: 'yesterday',
        name: 'Yesterday app',
        lastActiveAt: at(2026, 11, 18),
      },
      {
        ...APP,
        id: 'this-year',
        clientId: 'this-year',
        name: 'This year',
        lastActiveAt: at(2026, 11, 7),
      },
    ]);
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    const region = screen.getByRole('region', { name: 'Sessions' });
    const actions = within(region).getAllByRole('button');
    expect(actions.map((action) => action.getAttribute('aria-label'))).toEqual([
      'Sign out Chrome on macOS, this session',
      'Sign out Notebook',
      'Sign out Yesterday app',
      'Sign out This year',
      'Sign out Last year',
    ]);
    const descriptions = [
      'Active now',
      'Last used today',
      'Last used yesterday',
      'Last used Nov 7',
      'Last used Dec 31, 2025',
    ];
    for (const [index, description] of descriptions.entries()) {
      expect(actions[index]).toHaveAccessibleDescription(description);
      expect(within(region).getByText(description)).toBeVisible();
    }
    expect(within(region).queryByText(/^Signed in /)).toBeNull();
    expect(within(region).queryByText(/sign-ins/)).toBeNull();
  });

  test('uses the refreshed list date after local midnight without remounting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 19, 23, 50));
    const { fake, queries } = mountSessions([
      { ...APP, lastActiveAt: new Date(2026, 10, 19, 23, 40).toISOString() },
    ]);
    const action = await screen.findByRole('button', { name: 'Sign out Notebook' });
    expect(action).toHaveAccessibleDescription('Last used today');
    vi.setSystemTime(new Date(2026, 10, 20, 0, 10));
    fake.sessions.items.push({
      ...APP,
      id: 'after-midnight',
      clientId: 'after-midnight',
      name: 'New day app',
      lastActiveAt: new Date(2026, 10, 20, 0, 5).toISOString(),
    });
    await act(() =>
      queries.refetchQueries({ queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions() }),
    );
    await waitFor(() => expect(action).toHaveAccessibleDescription('Last used yesterday'));
    expect(
      screen.getByRole('button', { name: 'Sign out New day app' }),
    ).toHaveAccessibleDescription('Last used today');
  });

  test('recognizes yesterday across a year boundary using local calendar days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    mountSessions([{ ...APP, lastActiveAt: new Date(2026, 11, 31, 23, 50).toISOString() }]);
    expect(
      await screen.findByRole('button', { name: 'Sign out Notebook' }),
    ).toHaveAccessibleDescription('Last used yesterday');
  });

  test.each([
    { session: APP, name: 'Notebook' },
    { session: BROWSER, name: 'Chrome on macOS' },
  ])(
    'ends every $name sign-in with one DELETE each and removes the group',
    async ({ session, name }) => {
      const { fake } = mountSessions([
        session,
        { ...session, id: 'second-sign-in' },
        {
          ...APP,
          id: 'untouched',
          clientId: 'untouched',
          name: 'Another app',
        },
      ]);
      await confirmSignOut(name);
      await screen.findByText('Signed out');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.queryByRole('button', { name: `Sign out ${name}`, exact: true })).toBeNull();
      expect(screen.getByRole('button', { name: 'Sign out Another app' })).toBeVisible();
      expect(
        fake.requests
          .filter((request) => request.operation === 'me.sessions.end')
          .map(({ method, params }) => [method, params.sessionId])
          .sort(),
      ).toEqual(
        [
          ['DELETE', session.id],
          ['DELETE', 'second-sign-in'],
        ].sort(),
      );
      expect(fake.sessions.items.map(({ id: sessionId }) => sessionId)).toEqual(['untouched']);
    },
  );

  test('refetches after a partial group failure, keeps the failure visible, and can retry', async () => {
    const { fake, queries } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    const beforeReads = fake.requests.filter(
      (request) => request.operation === 'me.sessions.list',
    ).length;
    fake.failNext('me.sessions.end', { status: 409 });
    await confirmSignOut('Notebook');
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    expect(screen.queryByText('Signed out')).toBeNull();
    expect(fake.requests.filter((request) => request.operation === 'me.sessions.end')).toHaveLength(
      2,
    );
    expect(
      fake.requests.filter((request) => request.operation === 'me.sessions.list').length,
    ).toBeGreaterThan(beforeReads);
    expect(fake.sessions.items).toEqual([APP]);
    await waitFor(() =>
      expect(queries.getQueryData(settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions())).toEqual(
        fake.sessions,
      ),
    );
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription('That Notebook session will be signed out.'),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out', exact: true }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
  });

  test('waits for every sign-out answer before refetching or showing a partial failure', async () => {
    const { fake } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    const failed = fake.hold('me.sessions.end', { phase: 'answer' });
    const pending = fake.hold('me.sessions.end', { phase: 'answer' });
    onTestFinished(() => {
      failed.release();
      pending.release();
    });
    const failureAnswered = Promise.withResolvers<void>();
    routePublicApiRequests(window, async (_scope, url, init) => {
      const response = await fetch(url, init);
      if (init?.method === 'DELETE' && response.status === 409) {
        const body = await response.text();
        vi.spyOn(response, 'text').mockImplementation(async () => {
          failureAnswered.resolve();
          return body;
        });
      }
      return response;
    });
    fake.failNext('me.sessions.end', { status: 409 });
    const reads = fake.requests.filter(
      (request) => request.operation === 'me.sessions.list',
    ).length;
    await confirmSignOut('Notebook');
    await Promise.all([failed.reached, pending.reached]);
    await act(async () => {
      failed.release();
      await failureAnswered.promise;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Signing out', exact: true })).toBeDisabled();
    expect(
      fake.requests.filter((request) => request.operation === 'me.sessions.list'),
    ).toHaveLength(reads);
    await act(async () => pending.release());
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription('That Notebook session will be signed out.'),
    );
    expect(
      fake.requests.filter((request) => request.operation === 'me.sessions.list').length,
    ).toBeGreaterThan(reads);
  });

  test('confirms and ends the refreshed membership of the selected group', async () => {
    const { fake, queries } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out Notebook' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Sign out Notebook?' });
    expect(dialog).toHaveAccessibleDescription('This signs out all 2 Notebook sign-ins.');
    fake.sessions.items.push(
      { ...APP, id: 'new-sign-in' },
      { ...APP, id: 'different-app', clientId: 'different-app' },
    );
    await act(() =>
      queries.refetchQueries({ queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions() }),
    );
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription('This signs out all 3 Notebook sign-ins.'),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out', exact: true }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fake.sessions.items.map(({ id: sessionId }) => sessionId)).toEqual(['different-app']);
    expect(screen.getByRole('button', { name: 'Sign out Notebook' })).toBeVisible();
  });

  test.each([
    { status: 404, applied: true },
    { answer: 'none' as const, applied: true },
    { answer: 'none' as const, applied: false },
  ])('ends a group when one sign-in returns %j', async (failure) => {
    const { fake } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    fake.failNext('me.sessions.end', failure);
    await confirmSignOut('Notebook');
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fake.sessions.items).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
    expect(fake.requests.filter((request) => request.operation === 'me.sessions.end')).toHaveLength(
      'answer' in failure ? 3 : 2,
    );
  });

  test('keeps loaded sessions available after a background refresh fails', async () => {
    const { fake, queries } = mountSessions();
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    fake.failNext('me.sessions.list', { status: 403 });
    const queryKey = settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions();
    await act(() => queries.refetchQueries({ queryKey }));
    expect(queries.getQueryState(queryKey)?.status).toBe('error');
    expect(screen.queryByText("Couldn't load sessions.")).toBeNull();
    await confirmSignOut('Notebook');
    await screen.findByText('Signed out');
  });

  test('treats a declared missing session as already signed out', async () => {
    const { fake } = mountSessions();
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    fake.failNext('me.sessions.end', { status: 404, applied: true });
    await confirmSignOut('Notebook');
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
  });

  test('retains the session when the sign-out route is missing', async () => {
    const { fake } = mountSessions();
    fake.failNext('me.sessions.end', { status: 404, message: 'Route not found' });
    await confirmSignOut('Notebook');
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    expect(screen.queryByText('Signed out')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Sign out Notebook' })).toBeVisible();
  });

  test.each([{ status: 409 }, { status: 500 }, { answer: 'none' as const, applied: false }])(
    'keeps the dialog open when the repeated sign-out fails: %j',
    async (failure) => {
      const { fake } = mountSessions();
      await screen.findByRole('button', { name: 'Sign out Notebook' });
      fake.failNext('me.sessions.end', { answer: 'none', applied: false });
      fake.failNext('me.sessions.end', failure);
      await confirmSignOut('Notebook');
      const dialog = screen.getByRole('alertdialog');
      await waitFor(() =>
        expect(within(dialog).getByRole('alert')).toHaveTextContent(
          "Couldn't sign out. Try again.",
        ),
      );
      expect(screen.queryByText('Signed out')).toBeNull();
      expect(fake.sessions.items).toEqual([APP]);
      expect(
        fake.requests.filter((request) => request.operation === 'me.sessions.end'),
      ).toHaveLength(2);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    },
  );

  test('does not claim sign-out when the list hides an app connection that was not ended', async () => {
    const { fake, queries } = mountSessions();
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    routePublicApiRequests(window, async (_scope, url, init) => {
      const response = await fetch(url, init);
      return new URL(url, location.origin).pathname === '/v1/me/sessions'
        ? Response.json({ items: [], nextCursor: null })
        : response;
    });
    fake.failNext('me.sessions.end', { answer: 'none', applied: false });
    fake.failNext('me.sessions.end', { status: 409 });
    await confirmSignOut('Notebook');
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    await waitFor(() =>
      expect(queries.getQueryData(settingsKeys(SETTINGS_API_ACCOUNT.userId).sessions())).toEqual({
        items: [],
        nextCursor: null,
      }),
    );
    expect(fake.sessions.items).toEqual([APP]);
    expect(screen.queryByText('Signed out')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  });

  test('shows a failed load and lets Retry load the sessions', async () => {
    const { fake } = mountSessions();
    fake.failNext('me.sessions.list', { status: 403 });
    await screen.findByText("Couldn't load sessions.");
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Sign out Notebook' })).toBeVisible();
  });
});
