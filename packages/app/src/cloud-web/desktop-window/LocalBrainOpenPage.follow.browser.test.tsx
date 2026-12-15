import { type CloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainOpenAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { getBrainScopeGeneration, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ShellDirection } from '../ShellDirection';
import { localBrain } from '../this-mac-home.test-helper';
import type { LocalBrainReopen } from './use-local-brain-open';

const follower = vi.hoisted(() => ({
  mounts: 0,
  server: null as string | null,
  reopening: null as LocalBrainReopen | null,
}));

vi.mock('@/App', () => ({
  BrainProviders: ({ children }: { children: ReactNode }) => (
    <>
      <output>Brain content</output>
      {children}
    </>
  ),
}));
vi.mock('../LocalBrainSettingsOpener', () => ({ LocalBrainSettingsOpener: () => null }));
vi.mock('./FollowLocalBrainServer', () => ({
  FollowLocalBrainServer: ({
    server,
    reopening,
  }: {
    server: string;
    reopening: LocalBrainReopen;
  }) => {
    follower.server = server;
    follower.reopening = reopening;
    useEffect(() => {
      follower.mounts += 1;
    }, []);
    return null;
  },
}));

import { LocalBrainOpenPage } from './LocalBrainOpenPage';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const parsed = parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
if (parsed === undefined) throw new Error('not a brain id');
const ATLAS = parsed;
const FIRST_SERVER = 'http://127.0.0.1:47001';
const NEXT_SERVER = 'http://127.0.0.1:47101';

afterEach(() => {
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  follower.mounts = 0;
  follower.server = null;
  follower.reopening = null;
});

function openDesktopWindow(open: () => BrainOpenAnswer) {
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main', answers: { open } });
  const endpoint = createLocalEndpointStandIn();
  const visits: string[] = [];
  const fetch: LocalEndpointFetch = (url, init) => {
    if (new URL(url).pathname.startsWith('/v1/me/brains/')) {
      visits.push(url);
      return Promise.resolve(
        Response.json({ brainId: ATLAS, lastOpenedAt: new Date().toISOString() }),
      );
    }
    return endpoint.inputs.fetch(url, init);
  };
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs, fetch }));
  endpoint.answerLocal('brains.list', () => ({
    items: [localBrain(ATLAS, 'Atlas')],
    nextCursor: null,
  }));
  return { bridge, visits };
}

function renderBrain() {
  const root = createRootRoute({ component: () => <Outlet /> });
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/this-device/$brainId',
    component: function BrainPage() {
      const brainId = parseDeviceBrainId(brain.useParams().brainId);
      if (brainId === undefined) throw new Error('not a brain id');
      return <LocalBrainOpenPage key={brainId} brainId={brainId} />;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([brain]),
    history: createMemoryHistory({ initialEntries: [`/this-device/${ATLAS}`] }),
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <ShellDirection>
        <RouterProvider router={router} />
      </ShellDirection>
    </QueryClientProvider>,
  );
}

function reopening(): LocalBrainReopen {
  if (follower.reopening === null) throw new Error('the brain shows no follower');
  return follower.reopening;
}

async function brainShown(desktop: ReturnType<typeof openDesktopWindow>) {
  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(desktop.visits).toHaveLength(1));
}

test('asking to open the brain again asks main once and leaves the page as it is', async () => {
  const desktop = openDesktopWindow(() => ({ kind: 'ready', origin: FIRST_SERVER }));
  renderBrain();
  await brainShown(desktop);

  await expect(reopening().reopen()).resolves.toEqual({ kind: 'ready', origin: FIRST_SERVER });

  expect(desktop.bridge.requests.open.map((request) => request.brainId)).toEqual([ATLAS, ATLAS]);
  expect(screen.getByText('Brain content')).toBeVisible();
  expect(follower.mounts).toBe(1);
  expect(getShownBrain()).toMatchObject({ kind: 'local', server: FIRST_SERVER });
});

test("moving to a new address mounts the brain's providers again after the scope reset, on the new server, without opening the page again or counting a visit", async () => {
  const desktop = openDesktopWindow(() => ({ kind: 'ready', origin: FIRST_SERVER }));
  renderBrain();
  await brainShown(desktop);
  const generation = getBrainScopeGeneration();

  act(() => reopening().moveTo(NEXT_SERVER));

  await vi.waitFor(() => expect(follower.mounts).toBe(2));
  expect(follower.server).toBe(NEXT_SERVER);
  expect(getShownBrain()).toMatchObject({ kind: 'local', server: NEXT_SERVER });
  expect(getBrainScopeGeneration()).toBe(generation + 1);
  expect(desktop.bridge.requests.open).toHaveLength(1);
  expect(desktop.visits).toHaveLength(1);
});

test('a re-open that fails shows the page a first open shows for that answer, with no brain entered, and Try again opens it', async () => {
  const desktop = openDesktopWindow(() => ({ kind: 'ready', origin: FIRST_SERVER }));
  renderBrain();
  await brainShown(desktop);
  const generation = getBrainScopeGeneration();

  act(() => reopening().fail({ kind: 'folder-not-found', folder: '/Users/someone/Atlas' }));

  await screen.findByRole('heading', { name: "Couldn't find the folder for Atlas" });
  expect(getShownBrain()).toBeNull();
  expect(getBrainScopeGeneration()).toBe(generation + 1);

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Brain content');
  expect(desktop.bridge.requests.open).toHaveLength(2);
  expect(getShownBrain()).toMatchObject({ kind: 'local', server: FIRST_SERVER });
  expect(desktop.visits).toHaveLength(1);
});
