import { BASE16_SLOTS } from '@inkeep/openknowledge-core/theme/base16';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { rememberLastWorkspace } from '@/lib/last-open-brain';
import { toast } from '@/lib/toast';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AccountPage } from './AccountPage';
import type { AccountReturn } from './account-return';
import { ShellAccountSettings } from './ShellAccountSettings';
import { ShellFrame } from './ShellFrame';
import { shellQueries } from './shell-data';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const SALES = { workspaceId: 'ws_sales', name: 'Sales', alias: 'sales' };

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  installNotificationsApi();
});

afterEach(async () => {
  try {
    await waitForToastRemovals();
  } finally {
    cleanup();
    toast.clearAll();
    queryClient.clear();
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    const fake = installed;
    installed = undefined;
    fake?.uninstall();
  }
});

function ShellWithAccountSettings() {
  return (
    <ShellAccountSettings>
      <ShellFrame />
    </ShellAccountSettings>
  );
}

function openAccountPage(
  origin?: AccountReturn,
  beforeWorkspaceLoad?: () => Promise<void>,
  { entry = '/~/account', accountSettings = false } = {},
) {
  const root = createRootRoute({
    component: accountSettings ? ShellWithAccountSettings : ShellFrame,
  });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: '/~/account', component: AccountPage }),
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace',
      component: () => null,
      beforeLoad: beforeWorkspaceLoad,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/~/settings/$',
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/$brain/',
      component: () => null,
    }),
  ]);
  const history = createMemoryHistory({ initialEntries: [entry] });
  if (origin !== undefined) history.replace(entry, { accountReturn: origin });
  const router = createRouter({
    routeTree,
    history,
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
      <BaseToaster />
    </QueryClientProvider>,
  );
  return router;
}

describe("the account page's settings sidebar", () => {
  test('leads to the workspace where / would land them, not the first listed', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, SALES],
      brains: [
        {
          brainId: 'b0000013-0000-4000-8000-000000000000',
          workspaceId: SALES.workspaceId,
          name: 'Pipeline',
          alias: 'pipeline',
          lastOpenedAt: '2026-10-28T09:00:00.000Z',
        },
      ],
    });
    rememberLastWorkspace('user_someone_else_00000000000000000', DOCS.workspaceId);
    openAccountPage();
    await screen.findByRole('list', { name: 'Workspace' });
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe('/sales'),
    );
  });

  test("follows this browser's last workspace while it is still one of theirs", async () => {
    installed = installSettingsApi({ workspaces: [DOCS, SALES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, SALES.workspaceId);
    openAccountPage();
    await screen.findByRole('list', { name: 'Workspace' });
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe('/sales'),
    );
  });

  test('shows the account preference destination and the originating workspace settings', async () => {
    installed = installSettingsApi({ workspaces: [DOCS, SALES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, SALES.workspaceId);
    openAccountPage({ workspace: DOCS.alias });
    const preferences = await screen.findByRole('link', { name: 'Appearance and editing' });
    expect(preferences.getAttribute('aria-current')).toBe('page');
    const storage = await screen.findByRole('link', { name: 'Storage' });
    expect(storage.getAttribute('href')).toBe('/docs/~/settings/storage');
    const back = screen.getByRole('link', { name: 'Back to app' });
    expect(back.getAttribute('href')).toBe('/docs');
    expect(screen.getByRole('heading', { level: 1, name: 'Appearance and editing' })).toBeTruthy();
  });

  test.each([
    { project: 'handbook', label: 'Back to brain', href: '/docs/handbook/' },
    { project: 'removed', label: 'Back to app', href: '/docs' },
  ])('offers "$label" at $href for the $project origin', async ({ project, label, href }) => {
    installed = installSettingsApi({
      workspaces: [DOCS],
      brains: [
        {
          brainId: 'b0000012-0000-4000-8000-000000000000',
          workspaceId: DOCS.workspaceId,
          name: 'Handbook',
          alias: 'handbook',
        },
      ],
    });
    openAccountPage({ workspace: DOCS.alias, project });
    const brains = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(DOCS.workspaceId);
    await waitFor(() => expect(queryClient.getQueryState(brains.queryKey)?.status).toBe('success'));
    const back = await screen.findByRole('link', { name: label });
    expect(back.getAttribute('href')).toBe(href);
  });

  test('keeps account navigation available without a workspace', async () => {
    installed = installSettingsApi({ workspaces: [] });
    openAccountPage();
    const preferences = await screen.findByRole('link', { name: 'Appearance and editing' });
    expect(preferences.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe('/');
  });

  test.each([
    { origin: undefined, returnPath: '/' },
    { origin: { workspace: DOCS.alias }, returnPath: '/docs' },
  ])(
    'keeps account navigation and retry feedback through a failed retry ($returnPath)',
    async ({ origin, returnPath }) => {
      installed = installSettingsApi({ workspaces: [DOCS] });
      installed.failNext('workspaces.list', { status: 403 });
      openAccountPage(origin);
      const queryKey = shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces().queryKey;
      await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe('error'));
      const expectNavigation = () => {
        expect(
          screen.getByRole('link', { name: 'Appearance and editing' }).getAttribute('aria-current'),
        ).toBe('page');
        expect(screen.getByRole('link', { name: 'Workspaces' }).getAttribute('href')).toBe(
          '/~/account/workspaces',
        );
        expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe(
          returnPath,
        );
      };
      await waitFor(expectNavigation);
      await screen.findByText("Couldn't load workspaces.");
      const retry = screen.getByRole('button', { name: 'Try again' });
      const held = installed.hold('workspaces.list');
      installed.failNext('workspaces.list', { status: 403 });
      try {
        await userEvent.click(retry);
        await held.reached;
        await screen.findByRole('button', { name: 'Retrying…' });
        expectNavigation();
      } finally {
        held.release();
      }
      const failedLine = 'The retry failed. Try again.';
      await screen.findByText(failedLine);
      expectNavigation();
      const card = screen.getByRole('dialog', { name: "Couldn't load workspaces." });
      const errorGlyph = '[data-slot="notice-icon"] .lucide-circle-alert';
      expect(card.querySelector(errorGlyph)).toBeVisible();
      await document.fonts.ready;
      const height = card.offsetHeight;
      expect(height).toBeGreaterThan(0);
      const recovery = installed.hold('workspaces.list');
      try {
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await recovery.reached;
        const busy = await screen.findByRole('button', { name: 'Retrying…' });
        expect(card).toContainElement(busy);
        expect(busy).toHaveAttribute('aria-disabled', 'true');
        expect(busy.querySelector('[role="status"]')).toBeVisible();
        expect(card).toHaveAccessibleName("Couldn't load workspaces.");
        expect.soft(card).toHaveAccessibleDescription(failedLine);
        expect.soft(card.querySelector(errorGlyph)).toBeVisible();
        expect.soft(card.querySelector('[data-slot="notice-icon"] [role="status"]')).toBeNull();
        expect.soft(card.offsetHeight).toBe(height);
      } finally {
        recovery.release();
      }
      const workspace = await screen.findByRole('list', { name: 'Workspace' });
      expect(within(workspace).getByRole('link', { name: 'Storage' })).toHaveAttribute(
        'href',
        '/docs/~/settings/storage',
      );
      await waitFor(() => expect(screen.queryByText("Couldn't load workspaces.")).toBeNull());
    },
  );

  test('keeps the originating workspace when Settings is selected again from the account menu', async () => {
    installed = installSettingsApi({ workspaces: [DOCS, SALES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, SALES.workspaceId);
    const router = openAccountPage({ workspace: DOCS.alias });
    const workspace = await screen.findByRole('list', { name: 'Workspace' });
    expect(within(workspace).getByRole('link', { name: 'Storage' })).toHaveAttribute(
      'href',
      '/docs/~/settings/storage',
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Account menu for Sam' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect(screen.getByRole('link', { name: 'Storage' }).getAttribute('href')).toBe(
      '/docs/~/settings/storage',
    );
    expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe('/docs');
  });

  test('keeps the account sidebar origin while the next workspace is still opening', async () => {
    installed = installSettingsApi({ workspaces: [DOCS, SALES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, SALES.workspaceId);
    const opening = Promise.withResolvers<void>();
    const router = openAccountPage({ workspace: DOCS.alias }, () => opening.promise);
    const workspace = await screen.findByRole('list', { name: 'Workspace' });
    expect(within(workspace).getByRole('link', { name: 'Storage' })).toHaveAttribute(
      'href',
      '/docs/~/settings/storage',
    );
    const navigation = router.navigate({ to: '/$workspace', params: { workspace: SALES.alias } });
    try {
      await waitFor(() => expect(router.state.location.pathname).toBe('/sales'));
      expect(screen.getByRole('link', { name: 'Back to app' }).getAttribute('href')).toBe('/docs');
      expect(screen.getByRole('link', { name: 'Storage' }).getAttribute('href')).toBe(
        '/docs/~/settings/storage',
      );
    } finally {
      opening.resolve();
      await navigation;
    }
  });
});

function darkScheme(name: string, colorPrefix: string) {
  return {
    name,
    variant: 'dark' as const,
    palette: Object.fromEntries(
      BASE16_SLOTS.map((slot, index) => [
        slot,
        `#${colorPrefix}${index.toString(16).padStart(2, '0')}`,
      ]),
    ) as Record<(typeof BASE16_SLOTS)[number], string>,
  };
}

function paintedPalette(): string | null {
  return document.documentElement.getAttribute('data-color-theme');
}

function watchPalette(): () => (string | null)[] {
  const painted: (string | null)[] = [];
  const observer = new MutationObserver(() => painted.push(paintedPalette()));
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-color-theme'],
  });
  onTestFinished(() => {
    observer.disconnect();
    document.documentElement.removeAttribute('data-color-theme');
    document.getElementById('ok-saved-theme')?.remove();
  });
  return () => painted;
}

describe('saved themes on the account page', () => {
  test('deleting a saved theme that no mode uses keeps the chosen palette painted and saves no settings', async () => {
    const dusk = { id: 'saved-dusk', scheme: darkScheme('Dusk', '3c4d') };
    installed = installSettingsApi({
      workspaces: [DOCS],
      themes: [dusk, { id: 'saved-harbor', scheme: darkScheme('Harbor', '1f2a') }],
      settings: {
        'appearance.colorThemeLight': dusk.id,
        'appearance.colorThemeDark': dusk.id,
      },
    });
    const fake = installed;
    openAccountPage(undefined, undefined, {
      entry: '/~/account?colorThemes=open',
      accountSettings: true,
    });
    await waitFor(() => expect(paintedPalette()).toBe(dusk.id), { timeout: 10_000 });
    const painted = watchPalette();
    const settingsWrites = () =>
      fake.requests.filter((request) => request.operation === 'me.settings.update').length;
    const writesBefore = settingsWrites();

    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete Harbor' }, { timeout: 10_000 }),
    );
    await screen.findByRole('dialog', { name: 'Deleted Harbor.' }, { timeout: 10_000 });

    expect(painted().filter((palette) => palette !== dusk.id)).toEqual([]);
    expect(paintedPalette()).toBe(dusk.id);
    expect(settingsWrites()).toBe(writesBefore);
  });
});
