import { type AnyRoute, type AnyRouter, createRoute, Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { redirectOldBrainSettingsAddress } from './brain-settings-navigation';
import { CloudBrainSettingsDialog } from './SettingsPages';

function BrainPage() {
  return <div data-testid="brain-page" />;
}

export function brainSettingsRoutes(root: AnyRoute, page: () => ReactNode = BrainPage) {
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    validateSearch: brainSettingsSearch,
    component: function Brain() {
      const { workspace, brain: alias } = brain.useParams();
      return (
        <>
          <Outlet />
          <CloudBrainSettingsDialog workspace={workspace} brain={alias} />
        </>
      );
    },
  });
  return brain.addChildren([
    createRoute({ getParentRoute: () => brain, path: '/', component: page }),
    createRoute({
      getParentRoute: () => brain,
      path: '/~/settings/$',
      beforeLoad: ({ params, preload }) => {
        if (!preload) redirectOldBrainSettingsAddress(params);
      },
    }),
    createRoute({ getParentRoute: () => brain, path: '/~/$', component: page }),
  ]);
}

export function shownAddress(router: AnyRouter): string | undefined {
  const shown = router.state.resolvedLocation;
  return shown === undefined ? undefined : `${shown.pathname}${shown.searchStr}`;
}
