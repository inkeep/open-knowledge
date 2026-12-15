import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { useOpenSettingsPage } from './account-settings-opener';
import type { ShellRouterContext } from './router-context';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetPageAccountForTests();
  window.history.replaceState(null, '', '/');
});

async function mountBrainPage(entries: string[], desktopWindow = false, signedIn = true) {
  const bridge = desktopWindow ? ({ windowKind: 'main' } as const) : undefined;
  if (bridge !== undefined) vi.stubGlobal('okDesktop', bridge);
  if (desktopWindow && signedIn) bindPageAccount('account-ada');
  const openers: Array<ReturnType<typeof useOpenSettingsPage>> = [];
  function BrainPage() {
    openers.push(useOpenSettingsPage());
    return <h1>Project</h1>;
  }
  const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: Outlet,
  });
  const routeTree = root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/$brain/',
      component: BrainPage,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/~/account',
      component: () => <h1>Appearance and editing</h1>,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/$brain/~/settings/$',
      component: () => <h1>Project settings</h1>,
    }),
  ]);
  const history = createMemoryHistory({
    initialEntries: entries,
    initialIndex: entries.length - 1,
  });
  const router = createRouter({
    routeTree,
    history,
    context: bridge ?? {},
  });
  await act(async () => {
    renderWithI18n(<RouterProvider router={router} />);
  });
  await screen.findByRole('heading', { name: 'Project' });
  const latest = openers.at(-1);
  if (latest === undefined) throw new Error('the project page never rendered its opener');
  return { router, history, openSettingsPage: latest };
}

describe('opening account settings from a brain', () => {
  test('opens the account page directly and Back returns to the brain', async () => {
    const { router, history, openSettingsPage } = await mountBrainPage(['/acme/notes/']);

    await act(async () => {
      await openSettingsPage(null);
    });
    await screen.findByRole('heading', { name: 'Appearance and editing' });

    expect(router.state.location.pathname).toBe('/~/account');
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.state.accountReturn).toEqual({
      workspace: 'acme',
      project: 'notes',
    });

    await act(async () => {
      history.back();
    });
    await screen.findByRole('heading', { name: 'Project' });

    expect(router.state.location.hash).toBe('');
    expect(router.state.location.pathname).toBe('/acme/notes/');
  });
});
