import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { I18nProvider } from '@lingui/react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installShellClients } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { i18n } from '@/lib/i18n';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import {
  notePendingWriting,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import { toast } from '@/lib/toast';
import { ShellAccountMenu } from './ShellAccountMenu';

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

beforeAll(() => {
  installShellClients();
});

afterEach(async () => {
  try {
    await waitForToastRemovals();
  } finally {
    cleanup();
    toast.clearAll();
    vi.unstubAllGlobals();
    client?.clear();
    client = undefined;
    installed?.uninstall();
    installed = undefined;
  }
});

const ACCOUNT = SETTINGS_API_ACCOUNT.userId;

async function openMenu(accountId = ACCOUNT) {
  installed = installSettingsApi();
  client = createQueryClient();
  const root = createRootRoute({
    component: () => (
      <ShellSidebarProvider>
        <ShellAccountMenu
          accountId={accountId}
          account={{ name: 'Ada Lovelace', email: 'ada@example.com', image: null }}
          brainSignOut={null}
        />
      </ShellSidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
        <BaseToaster />
      </QueryClientProvider>
    </I18nProvider>,
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'Account menu for Ada Lovelace' }),
  );
  await screen.findByRole('menuitem', { name: 'Settings' });
}

describe('signing out while writing in a brain being set up has not reached it', () => {
  function holdUnacknowledgedWriting(accountId: string) {
    const meta = document.createElement('meta');
    meta.name = LAUNCHER_SHELL_META_NAME;
    meta.content = CLOUD_WEB_SHELL_META_CONTENT;
    document.head.append(meta);
    resetPageAccountForTests();
    bindPageAccount(accountId);
    recordAcceptedBrain(accountId, {
      brainId: 'brain-field-notes',
      workspaceId: 'w1',
      workspaceAlias: 'acme',
      alias: 'field-notes',
      name: 'Field notes',
      description: '',
      createdAt: 1_000,
      audience: 'team',
    });
    notePendingWriting(accountId, 'brain-field-notes');
    onTestFinished(() => {
      resetPendingBrainsForTests();
      resetPageAccountForTests();
      meta.remove();
      localStorage.clear();
    });
  }

  test('asks first, and Stay signed in keeps the account signed in', async () => {
    holdUnacknowledgedWriting(ACCOUNT);
    const navigations = catchPageNavigations();
    const signOutRequests = vi.fn(async () => Response.json({ success: true }));
    await openMenu();
    const routed = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/auth/sign-out') ? signOutRequests() : routed(input, init),
      ),
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Sign out before your writing reaches Field notes?',
    });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(signOutRequests).not.toHaveBeenCalled();
    expect(navigations).toEqual([]);
  });

  test('signs out when confirmed', async () => {
    holdUnacknowledgedWriting(ACCOUNT);
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Sign out before your writing reaches Field notes?',
    });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Sign out' }));

    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']),
    );
  });

  test('signs out without asking when no writing is waiting', async () => {
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));

    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
