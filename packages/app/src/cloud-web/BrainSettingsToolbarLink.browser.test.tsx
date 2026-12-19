import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainSettingsToolbarLink } from './BrainSettingsToolbarLink';
import { closeBrainSettings } from './brain-settings-navigation';
import type { FileAccess } from './file-access';

afterEach(() => cleanup());

const SHARED_FILE: FileAccess = {
  kind: 'file',
  brainId: 'prj_private',
  documentId: '00000000-0000-4000-8000-0000000000f1',
  documentPath: 'launch-plan',
  docExt: '.md',
  principalId: 'usr_settings',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function renderAt(path: string, fileAccess: FileAccess | null = null) {
  const rootRoute = createRootRoute({ component: Outlet });
  const brainRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$workspace/$brain',
    validateSearch: brainSettingsSearch,
    beforeLoad: () => ({ access: fileAccess }),
    component: Outlet,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      brainRoute.addChildren([
        createRoute({
          getParentRoute: () => brainRoute,
          path: '/',
          component: () => (
            <>
              <h1>Project</h1>
              <BrainSettingsToolbarLink />
            </>
          ),
        }),
        createRoute({
          getParentRoute: () => brainRoute,
          path: '/~/$',
          component: () => (
            <>
              <h1>Project page</h1>
              <BrainSettingsToolbarLink />
            </>
          ),
        }),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  renderWithI18n(
    <TooltipProvider>
      <RouterProvider router={router} />
    </TooltipProvider>,
  );
  return router;
}

test('in a brain, the Files toolbar link opens General settings over the open page, keeping its address', async () => {
  const router = renderAt('/acme/handbook/~/plans/launch#goals');
  await screen.findByRole('heading', { name: 'Project page' });

  const link = screen.getByRole('link', { name: 'Brain settings' });
  expect(link.getAttribute('href')).toBe('/acme/handbook/~/plans/launch?settings=general#goals');

  await userEvent.click(link);

  await vi.waitFor(() =>
    expect(router.state.location.href).toBe('/acme/handbook/~/plans/launch?settings=general#goals'),
  );
  expect(screen.getByRole('heading', { name: 'Project page' })).toBeVisible();
  expect(router.state.location.state.brainSettingsOpenedHere).toBe(true);
});

test('an outgoing brain cannot close the destination brain’s settings', async () => {
  const router = renderAt('/acme/notes/');
  await screen.findByRole('heading', { name: 'Project' });
  await router.navigate({ href: '/acme/handbook/?settings=general' });
  const navigate = vi.spyOn(router, 'navigate');
  closeBrainSettings(router, '/acme/notes');
  expect(navigate).not.toHaveBeenCalled();
  expect(router.history.location.href).toBe('/acme/handbook/?settings=general');
  navigate.mockRestore();
});

test('with only a shared file open, the Files toolbar has no brain settings link', async () => {
  renderAt('/acme/private/#/launch-plan', SHARED_FILE);
  await screen.findByRole('heading', { name: 'Project' });

  expect(screen.queryByRole('link', { name: 'Brain settings' })).toBeNull();
});
