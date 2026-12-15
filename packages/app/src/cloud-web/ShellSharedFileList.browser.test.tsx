import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellSharedFileList } from './ShellSharedFileList';
import type { SharedFile } from './shared-files';

const LAUNCH_PLAN: SharedFile = {
  id: '00000000-0000-4000-8000-0000000000f1',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
  title: 'Launch plan',
  sharedBy: { userId: 'user-sharer', name: 'Dima', image: null, email: 'sharer@example.test' },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspace: { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' },
  url: 'https://example.com/review-crew/handbook#/plans/launch',
};

afterEach(cleanup);

function renderSharedFilesAt(path: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <ShellSidebarProvider>
        <ShellSharedFileList files={[LAUNCH_PLAN]} />
        <Outlet />
      </ShellSidebarProvider>
    ),
  });
  const brainRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$workspace/$brain',
    component: Outlet,
  });
  const routeTree = rootRoute.addChildren([
    brainRoute.addChildren([
      createRoute({ getParentRoute: () => brainRoute, path: '~/$', component: () => null }),
    ]),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  renderWithI18n(
    <TooltipProvider>
      <RouterProvider router={router} />
    </TooltipProvider>,
  );
}

test('a shared file links to its page address and is the current page there under Shared with you', async () => {
  renderSharedFilesAt('/review-crew/handbook/~/plans/launch');
  const link = await screen.findByRole('link', { name: 'Launch plan' });
  expect(link.getAttribute('href')).toBe('/review-crew/handbook/~/plans/launch');
  expect(link.getAttribute('aria-current')).toBe('page');
});

test('another page of the same brain does not make the shared file current', async () => {
  renderSharedFilesAt('/review-crew/handbook/~/plans/budget');
  const link = await screen.findByRole('link', { name: 'Launch plan' });
  expect(link.getAttribute('aria-current')).toBeNull();
});
