import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, useLayoutEffect } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainScopeOutlet } from './BrainScopeOutlet';
import { brainSettingsRoutes } from './brain-settings-routes.test-helper';

const WORKSPACE = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const BRAIN = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: WORKSPACE.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

function PresentedAsSettingUp({ children }: { readonly children: ReactNode }) {
  useLayoutEffect(() => presentPendingBrain(BRAIN.brainId));
  return children;
}

function openSettingsWhileSettingUp(section: string) {
  const previousScope = getBrainScope();
  const fake = installSettingsApi({ workspaces: [WORKSPACE], brains: [BRAIN] });
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
    presentPendingBrain(null);
    act(() => switchBrainScope(previousScope));
    fake.uninstall();
  });
  const root = createRootRoute({ component: BrainScopeOutlet });
  const router = createRouter({
    routeTree: root.addChildren([
      brainSettingsRoutes(root, () => (
        <PresentedAsSettingUp>
          <h1>Brain page</h1>
        </PresentedAsSettingUp>
      )),
    ]),
    history: createMemoryHistory({ initialEntries: [`/acme/handbook/?settings=${section}`] }),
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

test.each(['people', 'published', 'preferences', 'trash'])(
  'the %s settings of a brain still being set up say they wait for setup and ask the brain nothing',
  async (section) => {
    const fake = openSettingsWhileSettingUp(section);

    expect(await screen.findByText('Available when setup finishes.')).toBeVisible();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(
      fake.requests
        .map((request) => request.operation)
        .filter((operation) =>
          [
            'brains.members.list',
            'brains.audience.get',
            'brains.site.pages.list',
            'brains.settings.get',
            'brains.trash.list',
          ].includes(operation),
        ),
    ).toEqual([]);
  },
);
