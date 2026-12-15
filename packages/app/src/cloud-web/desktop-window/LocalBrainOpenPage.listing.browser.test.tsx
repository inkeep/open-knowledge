import { type CloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { useShownBrainName, useShownLocalBrainFolder } from '@/lib/shown-brain-listing';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { localBrain } from '../this-mac-home.test-helper';
import { LocalBrainOpenPage } from './LocalBrainOpenPage';

vi.mock('@/App', () => ({
  BrainProviders: function ShownBrainDetails() {
    const name = useShownBrainName();
    const folder = useShownLocalBrainFolder();
    return <output>{`${name ?? 'no name'} in ${folder ?? 'no folder'}`}</output>;
  },
}));

const ATLAS = parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
if (ATLAS === undefined) throw new Error('the fixture brain id was refused');

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

test('a brain whose This Computer listing answers after it opened shows its name and folder once the listing arrives', async () => {
  const open = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      open: async () => {
        await open.promise;
        return { kind: 'ready', origin: 'http://127.0.0.1:47001' };
      },
    },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: 'https://cloud.example' as CloudServer,
      ...endpoint.inputs,
    }),
  );
  endpoint.answerLocal('brains.list', async () => {
    await listing.promise;
    return {
      items: [localBrain(ATLAS, 'Atlas', { folder: '/Users/ana/Atlas' })],
      nextCursor: null,
    };
  });
  const root = createRootRoute();
  const page = createRoute({
    getParentRoute: () => root,
    path: '/this-device/$brainId',
    component: () => <LocalBrainOpenPage brainId={ATLAS} />,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider
        router={createRouter({
          routeTree: root.addChildren([page]),
          history: createMemoryHistory({ initialEntries: [`/this-device/${ATLAS}`] }),
        })}
      />
    </QueryClientProvider>,
  );

  await act(async () => open.resolve());
  expect(await screen.findByRole('status')).toHaveProperty('textContent', 'no name in no folder');

  await act(async () => listing.resolve());

  await expect.poll(() => screen.getByRole('status').textContent).toBe('Atlas in /Users/ana/Atlas');
});
