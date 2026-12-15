import { I18nProvider } from '@lingui/react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test } from 'vitest';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { i18n } from '@/lib/i18n';
import { BillingStorageUsage } from './BillingStorageUsage';
import type { ShellWorkspace } from './shell-lists';

const GB = 1_000_000_000;
const WORKSPACE_ID = 'wsp_acme';
const BRAIN_ID = '5e2c9b7a-3d1f-4a6e-9c8b-2f0e1d4a6b3c';

const OWNER: ShellWorkspace = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: true,
  canUpdate: true,
  canManageMembers: true,
};

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  client?.clear();
  client = undefined;
  installed?.uninstall();
  installed = undefined;
});

function mountUsage({ usageUnavailable = false } = {}) {
  installed = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Acme',
        alias: 'acme',
        usageLimits: { documentStorage: 2 * GB, assetStorage: null },
      },
    ],
    privateBrains: [
      { brainId: BRAIN_ID, workspaceId: WORKSPACE_ID, storedBytes: { text: GB, files: 3 * GB } },
    ],
  });
  installed.setUsageUnavailable(WORKSPACE_ID, usageUnavailable);
  const queries = createQueryClient();
  client = queries;
  const root = createRootRoute({
    component: () => (
      <BillingStorageUsage accountId={SETTINGS_API_ACCOUNT.userId} workspace={OWNER} />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/acme'] }),
  });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queries}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return installed;
}

const usageReads = (fake: SettingsApiFake) =>
  fake.requests.filter(
    (request) =>
      request.operation === 'workspaces.get' &&
      request.params.workspaceId === WORKSPACE_ID &&
      request.params.includeUsage === 'true',
  );

const storageRouteReads = (fake: SettingsApiFake) =>
  fake.requests.filter((request) =>
    /\/storage(\/brains)?$/.test(new URL(request.url, window.location.origin).pathname),
  );

describe('the Storage row on Billing', () => {
  test('shows what documents and assets use from the workspace usage, against a limit where there is one, and links to Storage', async () => {
    const fake = mountUsage();

    expect(await screen.findByText(/Documents 1 GB of 2 GB/)).toBeTruthy();
    expect(screen.getByText(/Assets 3 GB used/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View storage' }).getAttribute('href')).toBe(
      '/acme/~/settings/storage',
    );
    expect(usageReads(fake)).toHaveLength(1);
    expect(storageRouteReads(fake)).toEqual([]);
  });

  test('says when storage could not be loaded instead of showing nothing', async () => {
    const fake = mountUsage({ usageUnavailable: true });

    expect((await screen.findByRole('alert', undefined, { timeout: 4000 })).textContent).toBe(
      "Storage couldn't be loaded.",
    );
    expect(screen.queryByText(/Documents/)).toBeNull();
    expect(screen.getByRole('link', { name: 'View storage' })).toBeTruthy();
    fake.setUsageUnavailable(WORKSPACE_ID, false);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText(/Documents 1 GB of 2 GB/)).toBeTruthy();
  });
});
