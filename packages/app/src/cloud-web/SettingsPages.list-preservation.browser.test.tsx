import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainScopeOutlet } from './BrainScopeOutlet';
import { brainSettingsRoutes } from './brain-settings-routes.test-helper';
import { shellQueries } from './shell-data';

const WORKSPACE = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const BRAIN = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: WORKSPACE.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

function settingsFixture() {
  const previousScope = getBrainScope();
  queryClient.clear();
  const fake = installSettingsApi({ workspaces: [WORKSPACE], brains: [BRAIN] });
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
    act(() => switchBrainScope(previousScope));
    fake.uninstall();
  });
  return fake;
}

function openSettings() {
  const root = createRootRoute({ component: BrainScopeOutlet });
  const router = createRouter({
    routeTree: root.addChildren([brainSettingsRoutes(root)]),
    history: createMemoryHistory({ initialEntries: ['/acme/handbook/?settings=general'] }),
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
}

function listRead(operation: 'workspaces.list' | 'brains.list') {
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  return operation === 'workspaces.list'
    ? queries.workspaces()
    : queries.brains(WORKSPACE.workspaceId);
}

async function expectPendingList(operation: 'workspaces.list' | 'brains.list') {
  const fake = settingsFixture();
  const held = fake.hold(operation);
  onTestFinished(held.release);
  openSettings();
  await held.reached;
  await expect.element(page.getByRole('heading', { level: 2, name: 'General' })).toBeVisible();
  expect(queryClient.getQueryState(listRead(operation).queryKey)).toMatchObject({
    status: 'pending',
    fetchStatus: 'fetching',
    data: undefined,
  });
  expect(screen.getByText('Loading', { exact: true })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again', exact: true })).toBeNull();
  held.release();
  await expect
    .element(page.getByRole('region', { name: 'Brain details', exact: true }))
    .toBeVisible();
  expect(fake.violations).toEqual([]);
}

test('a pending workspaces list keeps General loading until its answer arrives', async () => {
  await expectPendingList('workspaces.list');
});

test('a pending brains list keeps General loading until its answer arrives', async () => {
  await expectPendingList('brains.list');
});

test('a failed workspace refresh keeps the loaded General settings usable', async () => {
  const fake: SettingsApiFake = settingsFixture();
  openSettings();
  await expect
    .element(page.getByRole('region', { name: 'Brain details', exact: true }))
    .toBeVisible();
  const read = listRead('workspaces.list');
  expect(queryClient.getQueryData(read.queryKey)).toBeDefined();
  fake.failNext('workspaces.list', { status: 503 });
  fake.failNext('workspaces.list', { status: 503 });
  await act(() => queryClient.refetchQueries({ queryKey: read.queryKey, exact: true }));
  expect(queryClient.getQueryState(read.queryKey)).toMatchObject({
    status: 'error',
    fetchStatus: 'idle',
    fetchFailureCount: 2,
  });
  expect(queryClient.getQueryData(read.queryKey)).toBeDefined();
  await expect
    .element(page.getByRole('region', { name: 'Brain details', exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Edit name', exact: true })).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fake.violations).toEqual([]);
});
