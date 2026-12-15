import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type CloudServer,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainOpenAnswer, BrainOpenRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { SidebarContent } from '@/components/ui/base-sidebar';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import {
  type DesktopBridgeStandIn,
  installDesktopBridgeStandIn,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ShellDirection } from '../ShellDirection';
import { sidebarBrainNames } from '../shell-brain-tree.test-helper';
import { ThisMacBrainList } from '../ThisMacBrainList';
import { ThisMacHomeScreen } from '../ThisMacHomeScreen';
import { localBrain, THIS_MAC_HOME_PATH, thisMacHomeInputs } from '../this-mac-home.test-helper';
import { LocalBrainOpenPage } from './LocalBrainOpenPage';

vi.mock('@/App', () => ({ BrainProviders: () => <output>Brain content</output> }));

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const RECONNECT_BUDGET_MS = subscriptionRetryDelayMs(0, 1) + 1_000;

function deviceBrainId(value: string): DeviceBrainId {
  const parsed = parseDeviceBrainId(value);
  if (parsed === undefined) throw new Error(`not a brain id: ${value}`);
  return parsed;
}

const ATLAS = {
  brainId: deviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69'),
  name: 'Atlas',
  server: 'http://127.0.0.1:47001',
};
const BEACON = {
  brainId: deviceBrainId('6a4c3b2d-1e0f-4d9c-b8a7-2f3e4d5c6b7a'),
  name: 'Beacon',
  server: 'http://127.0.0.1:47002',
};
const BRAINS = [ATLAS, BEACON];
const SEEDED_OPENS: Readonly<Record<string, string>> = {
  [ATLAS.brainId]: '2026-11-02T12:00:00.000Z',
  [BEACON.brainId]: '2026-11-01T12:00:00.000Z',
};

interface Visit {
  readonly method: string | undefined;
  readonly url: string;
}

type VisitAnswer = 'records it' | 'refuses it' | 'never answers';

interface DesktopWindow {
  readonly endpoint: LocalEndpointStandIn;
  readonly bridge: DesktopBridgeStandIn;
  readonly visits: Visit[];
  listReads(): number;
  answerVisits(answer: VisitAnswer): void;
}

type OpenAnswer = (request: BrainOpenRequest) => BrainOpenAnswer | Promise<BrainOpenAnswer>;

const readyAt =
  (brain: (typeof BRAINS)[number]): OpenAnswer =>
  () => ({ kind: 'ready', origin: brain.server });

afterEach(() => {
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

function openDesktopWindow(open: OpenAnswer): DesktopWindow {
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main', answers: { open } });
  const endpoint = createLocalEndpointStandIn();
  const opened = new Map<string, string>(Object.entries(SEEDED_OPENS));
  const visits: Visit[] = [];
  let visitAnswer: VisitAnswer = 'records it';
  const brainServer: LocalEndpointFetch = async (url, init) => {
    visits.push({ method: init.method, url });
    const brain = BRAINS.find(({ server }) => server === new URL(url).origin);
    if (visitAnswer === 'never answers') return new Promise<Response>(() => {});
    if (visitAnswer === 'refuses it' || brain === undefined) {
      const refused = publicApiErrorEnvelope('NOT_FOUND', 'Not found');
      return new Response(refused.body, { status: refused.status, headers: refused.headers });
    }
    const lastOpenedAt = new Date().toISOString();
    opened.set(brain.brainId, lastOpenedAt);
    return Response.json({ brainId: brain.brainId, lastOpenedAt });
  };
  const fetch: LocalEndpointFetch = (url, init) =>
    BRAINS.some(({ server }) => server === new URL(url).origin)
      ? brainServer(url, init)
      : endpoint.inputs.fetch(url, init);
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs, fetch }));
  let reads = 0;
  endpoint.answerLocal('brains.list', () => {
    reads += 1;
    return {
      items: BRAINS.map(
        (brain): LocalListedBrain =>
          localBrain(brain.brainId, brain.name, {
            lastOpenedAt: opened.get(brain.brainId) ?? null,
          }),
      ),
      nextCursor: null,
    };
  });
  return {
    endpoint,
    bridge,
    visits,
    listReads: () => reads,
    answerVisits(answer) {
      visitAnswer = answer;
    },
  };
}

function renderWindowAt(path: string) {
  const { brains: _brains, ...homeInputs } = thisMacHomeInputs();
  const root = createRootRoute({
    component: () => (
      <ShellSidebarProvider defaultOpen>
        <ShellSidebar aria-label="Workspace">
          <SidebarContent>
            <ThisMacBrainList
              currentBrainId={null}
              openBrain={vi.fn()}
              newBrain={vi.fn()}
              openBrainSettings={homeInputs.openBrainSettings}
              revealBrainFolder={homeInputs.revealBrainFolder}
              openInNewWindow={homeInputs.openInNewWindow}
              platform={homeInputs.platform}
            />
          </SidebarContent>
        </ShellSidebar>
        <Outlet />
      </ShellSidebarProvider>
    ),
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: '/this-device/',
    component: () => <ThisMacHomeScreen {...homeInputs} />,
  });
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/this-device/$brainId',
    component: function BrainPage() {
      const brainId = deviceBrainId(brain.useParams().brainId);
      return <LocalBrainOpenPage key={brainId} brainId={brainId} />;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([home, brain]),
    history: createMemoryHistory({ initialEntries: [path] }),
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
  return {
    go: async (to: string) => {
      await act(() => router.navigate({ to }));
    },
  };
}

function brainPath(brain: (typeof BRAINS)[number]): string {
  return `${THIS_MAC_HOME_PATH}/${brain.brainId}`;
}

function visitTo(brain: (typeof BRAINS)[number]): Visit {
  return { method: 'POST', url: `${brain.server}/v1/me/brains/${brain.brainId}/mark-opened` };
}

function jumpBackIn(): string[] {
  return within(screen.getByRole('region', { name: 'Jump back in' }))
    .queryAllByRole('link')
    .map((link) => link.textContent ?? '');
}

async function eventStreamOpen(desktop: DesktopWindow, states: readonly string[]) {
  await expect
    .poll(() => desktop.endpoint.connections.map(({ state }) => state), {
      timeout: RECONNECT_BUDGET_MS,
    })
    .toEqual(states);
}

async function listReadFinished(desktop: DesktopWindow, reads: number) {
  await vi.waitFor(() => expect(desktop.listReads()).toBe(reads));
  await vi.waitFor(() =>
    expect(queryClient.getQueryState(thisComputerBrainsReadOptions().queryKey)?.fetchStatus).toBe(
      'idle',
    ),
  );
}

test("opening a local brain records one visit on that brain's own server once the open is ready, the sidebar then lists it first from one more read of This Mac's brains, and Home shows it first with no further read", async () => {
  const desktop = openDesktopWindow(readyAt(BEACON));
  const window = renderWindowAt(THIS_MAC_HOME_PATH);
  await vi.waitFor(() => expect(jumpBackIn()).toEqual(['Atlas', 'Beacon']));
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Atlas', 'Beacon']));
  const readsBefore = desktop.listReads();

  await window.go(brainPath(BEACON));
  await screen.findByText('Brain content');

  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
  expect(desktop.visits).toEqual([visitTo(BEACON)]);
  expect(desktop.listReads()).toBe(readsBefore + 1);

  await window.go(THIS_MAC_HOME_PATH);
  await vi.waitFor(() => expect(jumpBackIn()).toEqual(['Beacon', 'Atlas']));
  expect(desktop.listReads()).toBe(readsBefore + 1);
});

test('a brain in its first import records no visit while the import shows, and one when the import ends and the brain shows', async () => {
  const opening = Promise.withResolvers<BrainOpenAnswer>();
  const desktop = openDesktopWindow(() => opening.promise);
  renderWindowAt(brainPath(ATLAS));
  await vi.waitFor(() => expect(desktop.bridge.requests.open).toHaveLength(1));
  const [request] = desktop.bridge.requests.open;
  if (request === undefined) throw new Error('the page asked for no open');

  act(() =>
    desktop.bridge.sendOpenEvent({
      kind: 'progress',
      waiterId: request.waiterId,
      progress: { phase: 'importing', done: 3, total: 10 },
    }),
  );
  await screen.findByRole('progressbar', { name: 'Setup progress' });
  expect(desktop.visits).toEqual([]);

  opening.resolve({ kind: 'ready', origin: ATLAS.server });

  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(desktop.visits).toEqual([visitTo(ATLAS)]));
});

test('an open that fails records no visit, and trying again until it is ready records one', async () => {
  let opens = 0;
  const desktop = openDesktopWindow(() => {
    opens += 1;
    return opens === 1
      ? { kind: 'failed', failure: { kind: 'could-not-start', message: 'It stopped at start.' } }
      : { kind: 'ready', origin: ATLAS.server };
  });
  renderWindowAt(brainPath(ATLAS));
  const tryAgain = await screen.findByRole('button', { name: 'Try again' });
  expect(desktop.visits).toEqual([]);

  await userEvent.click(tryAgain);

  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(desktop.visits).toEqual([visitTo(ATLAS)]));
  expect(desktop.bridge.requests.open).toHaveLength(2);
});

test("with the brain shown, a change to This Mac's brains as when a brain's server is replaced, a reconnection to the background process and bringing the window to the front each read the list again and record no further visit", async () => {
  const desktop = openDesktopWindow(readyAt(BEACON));
  renderWindowAt(brainPath(BEACON));
  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
  await eventStreamOpen(desktop, ['open']);
  const reads = desktop.listReads();
  await listReadFinished(desktop, reads);

  desktop.endpoint.sendEvent('brains');
  await listReadFinished(desktop, reads + 1);

  desktop.endpoint.dropEvents();
  await eventStreamOpen(desktop, ['closed', 'open']);
  await listReadFinished(desktop, reads + 2);

  onTestFinished(() => focusManager.setFocused(undefined));
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await listReadFinished(desktop, reads + 3);

  expect(desktop.visits).toEqual([visitTo(BEACON)]);
  expect(screen.getByText('Brain content')).toBeTruthy();
});

test('a visit that gets no answer holds up nothing and one the server refuses is not sent again, and neither reads the list again', async () => {
  const desktop = openDesktopWindow((request) => ({
    kind: 'ready',
    origin: BRAINS.find(({ brainId }) => brainId === request.brainId)?.server ?? ATLAS.server,
  }));
  desktop.answerVisits('never answers');
  const window = renderWindowAt(brainPath(BEACON));
  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(desktop.visits).toEqual([visitTo(BEACON)]));
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Atlas', 'Beacon']));
  const reads = desktop.listReads();

  desktop.answerVisits('refuses it');
  await window.go(brainPath(ATLAS));
  await screen.findByText('Brain content');
  await vi.waitFor(() => expect(desktop.visits).toEqual([visitTo(BEACON), visitTo(ATLAS)]));

  desktop.answerVisits('records it');
  await window.go(brainPath(BEACON));

  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
  expect(desktop.listReads()).toBe(reads + 1);
  expect(desktop.visits).toEqual([visitTo(BEACON), visitTo(ATLAS), visitTo(BEACON)]);
});
