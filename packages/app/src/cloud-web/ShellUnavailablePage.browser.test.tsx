import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BannerToaster, unmountBannerToasts } from '@/components/header-banner-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { rememberLastWorkspace } from '@/lib/last-open-brain';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { routeTree } from '@/routeTree.gen';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainUnavailable } from './BrainUnavailable';
import type { ShellRouterContext } from './router-context';
import { GoToHome, ShellPageError } from './ShellUnavailablePage';
import { shellQueries } from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const WORKSPACES_DOWN = { read: 'workspaces', error: new TypeError('Failed to fetch') } as const;

const OFFLINE = 'Not available offline. This will load when you reconnect.';

const HANDBOOK = {
  brainId: 'b0000012-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  installNotificationsApi();
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  forgetCloudReporter();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function openShellAt(path: string) {
  const router = createRouter({
    routeTree,
    context: { clients: clients() },
    history: createMemoryHistory({ initialEntries: [path] }),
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

function shellContent(): HTMLElement {
  const content = document.querySelector<HTMLElement>('[data-slot="shell-content"]');
  if (content === null) throw new Error('the shell frame is not on the page');
  return content;
}

function shownPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>('[data-slot="shell-page"]');
  if (page === null) throw new Error('no page is shown');
  return page;
}

function openInRouter(page: ReactNode, path = '/acme/handbook') {
  const root = createRootRoute({ component: Outlet });
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    component: () => page,
  });
  const tree = root.addChildren([
    brain.addChildren([createRoute({ getParentRoute: () => brain, path: '~/$' })]),
    createRoute({ getParentRoute: () => root, path: '/$workspace', component: () => null }),
  ]);
  const router = createRouter({
    routeTree: tree,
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

function recordReporterOpens(): { readonly count: () => number; readonly stop: () => void } {
  let opens = 0;
  const record = () => {
    opens += 1;
  };
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, record);
  return {
    count: () => opens,
    stop: () => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, record),
  };
}

async function goToHomeAt(scope: HTMLElement, href: string): Promise<HTMLElement> {
  await waitFor(() =>
    expect(within(scope).getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe(href),
  );
  return within(scope).getByRole('link', { name: 'Go to Home' });
}

function expectNoFailureSupport(page: HTMLElement) {
  expect(within(page).queryByRole('button', { name: 'Report a problem' })).toBeNull();
  expect(within(page).queryByRole('button', { name: 'Try again' })).toBeNull();
}

describe('a page the router does not know', () => {
  test("inside a workspace, shows Page not found in that workspace's frame with a way to its Home", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    openShellAt('/acme/~/nope');
    const heading = await screen.findByRole('heading', { name: 'Page not found' });
    expect(shellContent().contains(heading)).toBe(true);
    await waitFor(() =>
      expect(
        within(shellContent()).getByRole('link', { name: 'Go to Home' }).getAttribute('href'),
      ).toBe('/acme'),
    );
    const content = shellContent();
    expect(within(content).queryByRole('link', { name: 'See all your brains' })).toBeNull();
    expectNoFailureSupport(shownPage());
    expect(screen.queryByRole('link', { name: 'General' })).toBeNull();
  });

  test('with no workspace to go to, offers to set one up', async () => {
    installed = installSettingsApi({ workspaces: [] });
    openShellAt('/acme/~/nope');
    await screen.findByRole('heading', { name: 'Page not found' });
    const setUp = await screen.findByRole('link', { name: 'Set up a workspace' });
    expect(shownPage().contains(setUp)).toBe(true);
    expect(setUp.getAttribute('href')).toBe('/setup');
    expect(within(shownPage()).queryByRole('link', { name: 'Go to Home' })).toBeNull();
  });
});

describe('the way out to Home', () => {
  test('offers the account page in a desktop window with no workspace', async () => {
    installed = installSettingsApi({ workspaces: [] });
    const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
      component: () => <GoToHome workspaceAlias={null} homeFallback="account" />,
    });
    const router = createRouter({
      routeTree: root,
      context: { windowKind: 'main' },
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect((await screen.findByRole('link', { name: 'Go to account' })).getAttribute('href')).toBe(
      '/~/account',
    );
  });

  test('points at the bare address when the workspaces cannot be read', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    openShellAt('/~/nope');
    await screen.findByRole('heading', { name: 'Page not found' });
    await waitFor(() =>
      expect(
        queryClient.getQueryState(shellQueries(SETTINGS_API_ACCOUNT.id).workspaces().queryKey)
          ?.status,
      ).toBe('error'),
    );
    const home = within(shownPage()).getByRole('link', { name: 'Go to Home' });
    expect(home.getAttribute('href')).toBe('/');
  });

  test('is there before the landing workspace is known, then leads to its Home', async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [
        { ...HANDBOOK, workspaceId: DOCS.workspaceId, lastOpenedAt: '2026-10-20T09:00:00.000Z' },
      ],
    });
    const held = installed.hold('brains.list');
    openShellAt('/~/workspaces/ws_elsewhere');
    await screen.findByRole('heading', { name: "This page isn't available" });
    await held.reached;
    expect(within(shownPage()).getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe(
      '/',
    );
    held.release();
    await waitFor(() =>
      expect(
        within(shownPage()).getByRole('link', { name: 'Go to Home' }).getAttribute('href'),
      ).toBe('/docs'),
    );
  });

  test("leads to the landing workspace even though the bare address shows an error while another workspace's brain list can't be read", async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [
        { ...HANDBOOK, workspaceId: DOCS.workspaceId, lastOpenedAt: '2026-10-20T09:00:00.000Z' },
      ],
    });
    installed.failNext('brains.list', { status: 500 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    openShellAt('/~/workspaces/ws_elsewhere');
    await screen.findByRole('heading', { name: "This page isn't available" });
    await goToHomeAt(shownPage(), '/docs');
    expect(
      installed.requests
        .filter((request) => request.operation === 'brains.list')
        .map((request) => request.params.workspaceId)
        .slice(0, 2),
    ).toEqual([ACME.workspaceId, DOCS.workspaceId]);
  });

  test('is there when the account cannot be read offline', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('me.get', { answer: 'none', applied: false });
    onlineManager.setOnline(false);
    openShellAt('/');
    await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
    const card = shownPage();
    const { left, right } = card.getBoundingClientRect();
    expect([left, innerWidth - right]).toEqual([8, 8]);
    expect(within(card).getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe('/');
  });
});

describe('a failure page outside the frame', () => {
  test("applies this browser's cached language and direction while the account cannot be read", async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    for (let read = 0; read < 3; read += 1) installed.failNext('me.get', { status: 403 });
    localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, JSON.stringify({ pref: 'ar' }));
    openShellAt('/');
    await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
    await import('@/locales/ar/messages.json');
    await waitFor(() =>
      expect({
        lang: document.documentElement.getAttribute('lang'),
        dir: document.documentElement.getAttribute('dir'),
      }).toEqual({ lang: 'ar', dir: 'rtl' }),
    );
  });
});

describe('a workspace they cannot open', () => {
  test("offers their last workspace's Home and nothing the frame already offers", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    openShellAt('/globex');
    await screen.findByRole('heading', { name: "This page isn't available" });
    const page = shownPage();
    const home = await goToHomeAt(page, '/docs');
    expect(within(page).getAllByRole('link')).toEqual([home]);
    expectNoFailureSupport(page);
  });
});

describe('a page where something failed', () => {
  test('keeps Try again and opens the bug reporter from Report a problem', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    let retries = 0;
    const reporter = recordReporterOpens();
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    try {
      openInRouter(
        <ShellPageError
          title="Your workspaces couldn't be loaded."
          failure={WORKSPACES_DOWN}
          onRetry={() => {
            retries += 1;
          }}
          workspaceAlias="acme"
        />,
      );
      await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
      const page = shownPage();
      await within(page).findByRole('link', { name: 'Go to Home' });
      expect(within(page).getByRole('alert').textContent).toContain(
        "Your workspaces couldn't be loaded.",
      );
      await userEvent.click(within(page).getByRole('button', { name: 'Try again' }));
      expect(retries).toBe(1);
      await userEvent.click(within(page).getByRole('button', { name: 'Report a problem' }));
      await waitFor(() => expect(reporter.count()).toBe(1));
    } finally {
      reporter.stop();
    }
  });
});

describe('Report a problem on a failure page', () => {
  test('is offered only once the bug reporter is ready, and then opens it', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    onTestFinished(enterCloudWebPage());
    const reporter = recordReporterOpens();
    try {
      openInRouter(
        <ShellPageError
          title="Your workspaces couldn't be loaded."
          failure={WORKSPACES_DOWN}
          onRetry={() => {}}
          workspaceAlias="acme"
        />,
      );
      await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
      const page = shownPage();
      expect(within(page).queryByRole('button', { name: 'Report a problem' })).toBeNull();
      act(() => announceCloudReporter());
      await userEvent.click(within(page).getByRole('button', { name: 'Report a problem' }));
      await waitFor(() => expect(reporter.count()).toBe(1));
    } finally {
      reporter.stop();
    }
  });
});

describe('a failure page while offline', () => {
  test('says it will load on reconnect, keeps Try again, and announces both', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    onlineManager.setOnline(false);
    let retries = 0;
    openInRouter(
      <ShellPageError
        title="Your workspaces couldn't be loaded."
        failure={WORKSPACES_DOWN}
        onRetry={() => {
          retries += 1;
        }}
        workspaceAlias="acme"
      />,
    );
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const alert = within(shownPage()).getByRole('alert');
    expect(alert.textContent).toContain("Your workspaces couldn't be loaded.");
    expect(alert.textContent).toContain(OFFLINE);
    expect(within(alert).queryByRole('button', { name: 'Report a problem' })).toBeNull();
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(retries).toBe(1);
  });

  test('tries again by itself once the connection comes back', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    onlineManager.setOnline(false);
    let reconnects = 0;
    openInRouter(
      <ShellPageError
        title="Your workspaces couldn't be loaded."
        failure={WORKSPACES_DOWN}
        onRetry={() => {}}
        onReconnect={() => {
          reconnects += 1;
        }}
        workspaceAlias="acme"
      />,
    );
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    expect(reconnects).toBe(0);
    onlineManager.setOnline(true);
    expect(reconnects).toBe(1);
    await waitFor(() => expect(shownPage().textContent).not.toContain(OFFLINE));
  });
});

describe('the Go to Home link', () => {
  test('keeps the same focused link while its destination resolves', async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [HANDBOOK] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    const held = installed.hold('workspaces.list');
    openInRouter(<BrainUnavailable reason="refused" />);
    await screen.findByRole('heading', { name: "This brain isn't available" });
    const early = await within(shownPage()).findByRole('link', { name: 'Go to Home' });
    expect(early.getAttribute('href')).toBe('/');
    early.focus();
    held.release();
    const home = await goToHomeAt(shownPage(), '/acme');
    expect(home).toBe(early);
    expect(document.activeElement).toBe(early);
  });

  test.each([
    { read: 'me.get', heading: "Your account couldn't be loaded." },
    { read: 'workspaces.list', heading: "Your workspaces couldn't be loaded." },
  ] as const)(
    'does not read $read again when its failure page shows, so the page stays up',
    async ({ read, heading }) => {
      installed = installSettingsApi({ workspaces: [ACME] });
      const fake = installed;
      for (let failure = 0; failure < 20; failure += 1) fake.failNext(read, { status: 403 });
      const reads = () => fake.requests.filter((request) => request.operation === read).length;
      openShellAt('/acme');
      await screen.findByRole('heading', { name: heading });
      await within(shownPage()).findByRole('link', { name: 'Go to Home' });
      const shown = reads();

      for (let turn = 0; turn < 10; turn += 1)
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

      expect(reads()).toBe(shown);
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
    },
  );

  test('does not read the workspaces again when a refresh of a stale cached list fails', async () => {
    installed = installSettingsApi({ workspaces: [DOCS] });
    const fake = installed;
    const reads = () =>
      fake.requests.filter((request) => request.operation === 'workspaces.list').length;
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const firstRead = fake.hold('workspaces.list');
    openShellAt('/acme');
    await firstRead.reached;
    const refresh = fake.hold('workspaces.list');
    for (let failure = 0; failure < 20; failure += 1)
      fake.failNext('workspaces.list', { status: 403 });
    firstRead.release();
    await refresh.reached;
    vi.setSystemTime(Date.now() + 60_000);
    refresh.release();
    const heading = "Your workspaces couldn't be loaded.";
    await screen.findByRole('heading', { name: heading });
    await within(shownPage()).findByRole('link', { name: 'Go to Home' });
    const shown = reads();

    for (let turn = 0; turn < 10; turn += 1)
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(reads()).toBe(shown);
    expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
  });
});

describe('a brain that cannot be opened', () => {
  test("a refusal names no brain and offers only the way to its workspace's Home", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [HANDBOOK] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    openInRouter(<BrainUnavailable reason="refused" />);
    await screen.findByRole('heading', { name: "This brain isn't available" });
    const page = shownPage();
    await goToHomeAt(page, '/acme');
    expect(page.textContent).toContain(
      'It may have been moved or deleted, or you may not have access to it.',
    );
    expect(page.textContent).not.toContain(HANDBOOK.name);
    expect(page.textContent).not.toContain(HANDBOOK.alias);
    expectNoFailureSupport(page);
    expect(within(page).queryByRole('alert')).toBeNull();
  });

  test.each([
    { opened: 'a link to a page', scope: 'project', address: '/acme/handbook/~/f3' },
    { opened: 'a file that was open', scope: 'file', address: '/acme/handbook/~/f3' },
    {
      opened: 'a page shared from another workspace',
      scope: 'file',
      address: '/globex/handbook/~/f3',
    },
  ] as const)(
    'someone refused $opened sees that the page is not available, for any of the reasons that could be',
    async ({ scope, address }) => {
      installed = installSettingsApi({ workspaces: [ACME], brains: [] });
      openInRouter(<BrainUnavailable scope={scope} reason="refused" />, address);
      await screen.findByRole('heading', { name: "This page isn't available" });
      const page = shownPage();
      await goToHomeAt(page, '/acme');
      expect(page.textContent).toContain(
        'It may have been moved or deleted, or you may not have access to it.',
      );
      expect(within(page).queryByRole('button', { name: 'Try again' })).toBeNull();
    },
  );

  test('a connection failure names no brain and offers Try again and Report a problem', async () => {
    installed = installSettingsApi({ workspaces: [ACME], brains: [HANDBOOK] });
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    openInRouter(<BrainUnavailable reason="could-not-connect" />);
    await screen.findByRole('heading', { name: "Couldn't open this brain" });
    const page = shownPage();
    await within(page).findByRole('link', { name: 'Go to Home' });
    expect(within(page).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(within(page).getByRole('button', { name: 'Report a problem' })).toBeTruthy();
    const alert = within(page).getByRole('alert');
    expect(alert.textContent).toContain("Couldn't open this brain");
    expect(alert.textContent).toContain('Check your connection and try again.');
    expect(page.textContent).not.toContain(HANDBOOK.name);
    expect(page.textContent).not.toContain(HANDBOOK.alias);
  });

  test('a connection failure in a build too old for the cloud says to update instead of only to check the connection', async () => {
    installed = installSettingsApi({ workspaces: [ACME], brains: [HANDBOOK] });
    onTestFinished(resetAppUpdateRequiredForTests);
    onTestFinished(unmountBannerToasts);
    renderWithI18n(<BannerToaster />);
    reportAppUpdateRequired({
      source: 'release-floor',
      appVersion: '1.0.0-beta.10',
      minAppVersion: '1.0.0-beta.11',
    });
    openInRouter(<BrainUnavailable reason="could-not-connect" />);
    await screen.findByRole('heading', { name: "Couldn't open this brain" });
    const banner = await screen.findByTestId('app-update-required-banner');
    expect(banner.textContent).toContain('This page is out of date and can no longer sync.');
    expect(within(banner).getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  test('a refused page offline offers no Try again and does not promise to load on reconnect', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    onlineManager.setOnline(false);
    const retry = vi.fn();
    openInRouter(<BrainUnavailable scope="file" reason="refused" onRetry={retry} />);
    await screen.findByRole('heading', { name: "This page isn't available" });
    const page = shownPage();
    await within(page).findByRole('link', { name: 'Go to Home' });
    expect(page.textContent).not.toContain(OFFLINE);
    expect(within(page).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(retry).not.toHaveBeenCalled();
  });

  test('file-only recovery distinguishes manual retries from reconnects', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    const retry = vi.fn();
    openInRouter(<BrainUnavailable scope="file" reason="could-not-connect" onRetry={retry} />);
    await screen.findByRole('heading', { name: "Couldn't open document" });
    await userEvent.click(within(shownPage()).getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenNthCalledWith(1, 'manual');
    act(() => onlineManager.setOnline(false));
    act(() => onlineManager.setOnline(true));
    expect(retry).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenNthCalledWith(2, 'reconnect');
  });

  test('a failed keyboard Retry keeps focus through pending and blocks repeated activation', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    const attempt = Promise.withResolvers<void>();
    const retry = vi.fn(() => attempt.promise);
    function Failure() {
      const [pending, setPending] = useState(false);
      return (
        <BrainUnavailable
          scope="file"
          reason="could-not-connect"
          retryPending={pending}
          onRetry={() => {
            setPending(true);
            void retry().finally(() => setPending(false));
          }}
        />
      );
    }
    openInRouter(<Failure />);
    const button = await screen.findByRole('button', { name: 'Try again' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('Retrying');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await userEvent.keyboard('{Enter}');
    expect(retry).toHaveBeenCalledTimes(1);
    await act(async () => attempt.resolve());
    await screen.findByRole('button', { name: 'Try again' });
    expect(document.activeElement).toBe(button);
  });
});
