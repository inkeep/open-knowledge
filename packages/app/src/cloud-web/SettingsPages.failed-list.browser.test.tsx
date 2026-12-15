import { QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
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

function openSettings(operation: Parameters<SettingsApiFake['failNext']>[0]) {
  const previousScope = getBrainScope();
  const fake = installSettingsApi({ workspaces: [WORKSPACE], brains: [BRAIN] });
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
    act(() => switchBrainScope(previousScope));
    fake.uninstall();
  });
  fake.failNext(operation, { status: 503 });
  fake.failNext(operation, { status: 503 });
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
  return fake;
}

async function waitForFailedRead(queryKey: QueryKey) {
  await new Promise<void>((resolve) => {
    const inspect = () => {
      const state = queryClient.getQueryState(queryKey);
      if (state?.status === 'error' && state.fetchStatus === 'idle') resolve();
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(inspect);
    onTestFinished(unsubscribe);
    inspect();
  });
  expect(queryClient.getQueryState(queryKey)).toMatchObject({
    status: 'error',
    fetchStatus: 'idle',
    data: undefined,
    fetchFailureCount: 2,
  });
}

async function expectRecovery(operation: 'workspaces.list' | 'brains.list') {
  const fake = openSettings(operation);
  const heading = await screen.findByRole('heading', { level: 2, name: 'General' });
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  const read =
    operation === 'workspaces.list' ? queries.workspaces() : queries.brains(WORKSPACE.workspaceId);
  await waitForFailedRead(read.queryKey);
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent("This section couldn't be loaded.");
  await expect.element(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  expect(screen.queryByText('Loading', { exact: true })).toBeNull();
  const held = fake.hold(operation);
  onTestFinished(held.release);
  const retry = screen.getByRole('button', { name: 'Try again', exact: true });
  retry.focus();
  expect(document.activeElement).toBe(retry);
  await userEvent.keyboard('{Enter}');
  expect((await held.reached).operation).toBe(operation);
  const loading = await screen.findByText('Loading', { exact: true });
  const pendingRead = queryClient.getQueryState(read.queryKey);
  const pending = {
    operation,
    phase: 'pending',
    status: pendingRead?.status,
    fetchStatus: pendingRead?.fetchStatus,
    noData: pendingRead?.data === undefined,
    loadingConnected: loading.isConnected,
    retryConnected: retry.isConnected,
    headingConnected: heading.isConnected,
    activeTag: document.activeElement?.tagName,
    activeConnected: document.activeElement?.isConnected,
    headingOwnsFocus: document.activeElement === heading,
  };
  expect(pendingRead).toMatchObject({
    status: 'pending',
    fetchStatus: 'fetching',
    data: undefined,
  });
  expect(pending.loadingConnected).toBe(true);
  expect
    .soft(pending.headingOwnsFocus, `General owns focus during retry: ${JSON.stringify(pending)}`)
    .toBe(true);
  held.release();
  await expect
    .element(page.getByRole('region', { name: 'Brain details', exact: true }))
    .toBeVisible();
  await expect.element(page.getByText(BRAIN.name, { exact: true }).last()).toBeVisible();
  expect(fake.violations).toEqual([]);
  const recovered = {
    operation,
    phase: 'recovered',
    headingConnected: heading.isConnected,
    activeTag: document.activeElement?.tagName,
    activeConnected: document.activeElement?.isConnected,
    headingOwnsFocus: document.activeElement === heading,
  };
  expect
    .soft(
      recovered.headingOwnsFocus,
      `General owns focus after recovery: ${JSON.stringify(recovered)}`,
    )
    .toBe(true);
}

test('a failed workspaces list offers Try again and recovers General', async () => {
  await expectRecovery('workspaces.list');
});

test('a failed brains list offers Try again and recovers General', async () => {
  await expectRecovery('brains.list');
});
