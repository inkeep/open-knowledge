import {
  brainCapabilities,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { Route as productionBrainRoute } from '@/routes/$workspace/$brain/route';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { resetBrainSwitchForTests } from './brain-switch';
import type { ShellRouterContext } from './router-context';
import { installShellClients, shellQueries } from './shell-data';
import { SETTING_UP_POLL_MS } from './workspace-home-state';

vi.mock('@/App', () => ({ BrainProviders: () => <output>Brain content</output> }));

const ACCOUNT = {
  userId: 'creator',
  name: 'Casey',
  email: 'casey@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};
const WORKSPACE = {
  id: '33333333-2222-4333-8444-555555555555',
  name: 'Acme',
  alias: 'acme',
  description: '',
  role: 'member',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({
        permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
      }),
    ).capabilities,
    leave: { allowed: true, reasons: [] },
  },
};
const BRAIN = {
  brainId: '11111111-2222-4333-8444-555555555555',
  workspaceId: WORKSPACE.id,
  name: 'Roadmap',
  alias: 'roadmap',
  description: '',
  audience: 'team',
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  origin: null,
  url: null,
  collabUrl: null,
};
const SETTING_UP_RIGHTS = { role: null, ...brainCapabilities({ kind: 'setting_up' }) };
const OWNER_RIGHTS = {
  ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
};

let brain: 'pending' | 'ready' | 'gone';
let listRefused: boolean;
let brainReads: number;
let listReads: number;

function answer(url: URL): Response {
  if (url.pathname === '/v1/me') return Response.json(ACCOUNT);
  if (url.pathname === '/v1/workspaces')
    return Response.json({ items: [WORKSPACE], nextCursor: null });
  if (url.pathname === `/v1/workspaces/${WORKSPACE.id}/brains`) {
    listReads++;
    if (listRefused)
      return Response.json(
        { defined: true, code: 'FORBIDDEN', message: 'Workspace access denied' },
        { status: 403 },
      );
    return Response.json({
      items:
        brain === 'gone'
          ? []
          : [
              {
                ...BRAIN,
                status: brain,
                ...(brain === 'ready' ? OWNER_RIGHTS : SETTING_UP_RIGHTS),
                lastOpenedAt: null,
                owners: [],
              },
            ],
      nextCursor: null,
    });
  }
  if (url.pathname === `/v1/workspaces/${WORKSPACE.alias}/brains/${BRAIN.alias}`) {
    brainReads++;
    if (brain === 'gone') return new Response(null, { status: 404 });
    return Response.json(
      brain === 'ready'
        ? { ...BRAIN, status: 'ready', ...OWNER_RIGHTS }
        : { ...BRAIN, status: 'pending', ...SETTING_UP_RIGHTS },
    );
  }
  return new Response(null, { status: 404 });
}

function openBrainAddress() {
  const root = createRootRouteWithContext<ShellRouterContext>()({ component: Outlet });
  const brainRoute = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    beforeLoad: productionBrainRoute.options.beforeLoad,
    component: productionBrainRoute.options.component,
  });
  const router = createRouter({
    routeTree: root.addChildren([brainRoute]),
    context: { clients: clients() },
    trailingSlash: 'preserve',
    history: createMemoryHistory({ initialEntries: [`/${WORKSPACE.alias}/${BRAIN.alias}/`] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  brain = 'pending';
  listRefused = false;
  brainReads = 0;
  listReads = 0;
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: `/${WORKSPACE.alias}/${BRAIN.alias}` });
  routePublicApiRequests(window, async (_scope, input) => answer(new URL(input, location.origin)));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  resetBrainSwitchForTests();
});

async function advanceUntil(expectation: () => void) {
  await vi.waitFor(async () => {
    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS));
    expectation();
  });
}

test('its creator sees a brain being set up, and the page moves into the brain by itself once it is ready', async () => {
  const router = openBrainAddress();
  const heading = await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  expect(
    screen.getByText("This brain opens here by itself when it's ready.").closest('[role="status"]'),
  ).toContain(heading);
  expect(screen.queryByText('Brain content')).toBeNull();
  expect(screen.queryByRole('heading', { name: "This brain isn't available" })).toBeNull();
  expect(brainReads).toBe(1);
  const entry = router.state.location.href;

  brain = 'ready';

  await advanceUntil(() => expect(screen.getByText('Brain content')).toBeTruthy());
  expect(heading.isConnected).toBe(false);
  expect(brainReads).toBe(2);
  expect(router.state.location.href).toBe(entry);
});

test('while the brain is set up the page reads the list again and checks the brain only once the list shows it ready', async () => {
  openBrainAddress();
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  await vi.waitFor(() => expect(listReads).toBeGreaterThan(0));
  const firstListReads = listReads;

  await advanceUntil(() => expect(listReads).toBeGreaterThan(firstListReads + 1));
  expect(screen.getByRole('heading', { name: 'Setting up Roadmap' })).toBeTruthy();
  expect(brainReads).toBe(1);

  brain = 'ready';

  await advanceUntil(() => expect(screen.getByText('Brain content')).toBeTruthy());
  expect(brainReads).toBe(2);
});

test('a brain that stops being set up without becoming ready leaves the page for the unavailable one, which takes focus', async () => {
  openBrainAddress();
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });

  brain = 'gone';

  await advanceUntil(() =>
    expect(screen.getByRole('heading', { name: "This brain isn't available" })).toBeTruthy(),
  );
  const unavailable = screen.getByRole('heading', { name: "This brain isn't available" });
  await vi.waitFor(() => expect(document.activeElement).toBe(unavailable));
  expect(unavailable.getAttribute('data-slot')).toBe('arrival-heading');
  expect(screen.queryByText('Brain content')).toBeNull();
  expect(brainReads).toBe(2);
});

test('a list read before the brain existed does not keep the page from moving into the brain once it is ready', async () => {
  queryClient.setQueryData(shellQueries(ACCOUNT.userId).brains(WORKSPACE.id).queryKey, {
    items: [],
    nextCursor: null,
  });
  openBrainAddress();
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  await advanceUntil(() => expect(listReads).toBeGreaterThan(0));
  expect(screen.getByRole('heading', { name: 'Setting up Roadmap' })).toBeTruthy();
  const readsWhileSettingUp = brainReads;

  brain = 'ready';

  await advanceUntil(() => expect(screen.getByText('Brain content')).toBeTruthy());
  expect(brainReads).toBe(readsWhileSettingUp + 1);
});

test('focus kept outside the page stays there when the page hands off to the next one', async () => {
  const outside = document.createElement('button');
  outside.textContent = 'Search';
  document.body.append(outside);
  onTestFinished(() => outside.remove());
  openBrainAddress();
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  outside.focus();

  brain = 'gone';

  await advanceUntil(() =>
    expect(screen.getByRole('heading', { name: "This brain isn't available" })).toBeTruthy(),
  );
  expect(document.activeElement).toBe(outside);
});

test('a list read that fails hands the decision to the brain check, which can end the page', async () => {
  openBrainAddress();
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  expect(brainReads).toBe(1);

  listRefused = true;
  brain = 'gone';

  await advanceUntil(() =>
    expect(screen.getByRole('heading', { name: "This brain isn't available" })).toBeTruthy(),
  );
  expect(brainReads).toBe(2);
});
