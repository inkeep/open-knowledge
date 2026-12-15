import { I18nProvider } from '@lingui/react';
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { LeaveRequestDialog } from '@/components/LeaveRequestDialog';
import { SyncStatusIndicator } from '@/components/SyncStatusDot';
import { dynamicActivate } from '@/lib/activate-locale';
import { i18n } from '@/lib/i18n';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import {
  markPendingBrainReady,
  notePendingWriting,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { PendingWritingLeaveGuard } from './PendingWritingLeaveGuard';

afterEach(resetLeaveRequestsForTests);

let leaveCloudWebPage: () => void = () => {};

beforeEach(() => {
  leaveCloudWebPage = enterCloudWebPage();
});

afterEach(() => {
  leaveCloudWebPage();
});

const ACCOUNT = 'account-ada';
const BRAIN = 'brain-field-notes';
const path = { workspaceAlias: 'acme', alias: 'field-notes' };

afterEach(() => {
  cleanup();
  resetPendingBrainsForTests();
  localStorage.clear();
});

function recordBrainBeingSetUp() {
  recordAcceptedBrain(ACCOUNT, {
    brainId: BRAIN,
    workspaceId: 'w1',
    workspaceAlias: path.workspaceAlias,
    alias: path.alias,
    name: 'Field notes',
    description: '',
    createdAt: 1_000,
    audience: 'team',
  });
}

function renderInBrain(
  history = createMemoryHistory({ initialEntries: ['/acme/field-notes'] }),
  { withDot = false }: { withDot?: boolean } = {},
) {
  const root = createRootRoute({ component: Outlet });
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    component: () => (
      <>
        <p>In the brain</p>
        {withDot ? <SyncStatusIndicator issues={[]} brain="cloud" /> : null}
        <PendingWritingLeaveGuard accountId={ACCOUNT} path={path} />
        <Outlet />
      </>
    ),
  });
  const page = createRoute({
    getParentRoute: () => brain,
    path: '/settings',
    component: () => <p>Brain settings</p>,
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: '/$workspace',
    component: () => <p>Workspace home</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([brain.addChildren([page]), home]),
    history,
  });
  render(
    <I18nProvider i18n={i18n}>
      <RouterProvider router={router} />
      <LeaveRequestDialog />
    </I18nProvider>,
  );
  return router;
}

async function leaveForHome(router: ReturnType<typeof renderInBrain>) {
  await screen.findByText('In the brain');
  act(() => {
    void router.navigate({ to: '/$workspace', params: { workspace: 'acme' } });
  });
}

describe('leaving a brain being set up', () => {
  test("in a brain with the sync dot, asks in the dot's popover with focus on Stay, and Stay keeps you there", async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain(undefined, { withDot: true });

    await leaveForHome(router);
    const card = await screen.findByTestId('sync-status-leave-request');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(within(card).getByRole('heading').textContent).toBe(
      'Leave before your writing reaches Field notes?',
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
    );
    const trigger = screen.getByRole('button', {
      name: 'Leave before your writing reaches Field notes?',
    });
    const [request] = currentLeaveRequests();
    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    const translated = '¿Salir antes de que lo que escribiste llegue a Field notes?';
    expect(within(card).getByRole('heading').textContent).toBe(translated);
    expect(trigger).toHaveAccessibleName(translated);
    expect(currentLeaveRequests()[0]).toBe(request);
    const stay = within(card).getByRole('button', { name: 'Quedarme' });
    expect(stay).toHaveFocus();
    await userEvent.click(stay);

    await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());
    expect(router.state.location.pathname).toBe('/acme/field-notes');
  });

  test("in a brain with the sync dot, Leave in the dot's popover goes where you were heading", async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain(undefined, { withDot: true });

    await leaveForHome(router);
    const card = await screen.findByTestId('sync-status-leave-request');
    await userEvent.click(within(card).getByRole('button', { name: 'Leave' }));

    await screen.findByText('Workspace home');
    expect(router.state.location.pathname).toBe('/acme');
  });

  test("in a brain with the sync dot, a second way out tried while the dot's popover asks is where Leave goes", async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain(undefined, { withDot: true });

    await leaveForHome(router);
    await screen.findByTestId('sync-status-leave-request');
    const [askedFirst] = currentLeaveRequests();
    act(() => {
      void router.navigate({ to: '/$workspace', params: { workspace: 'beta' } });
    });
    await waitFor(() => expect(currentLeaveRequests()).not.toContain(askedFirst));
    const card = await screen.findByTestId('sync-status-leave-request');
    await userEvent.click(within(card).getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/beta'));
    expect(screen.getByText('Workspace home')).toBeTruthy();
  });

  test("in a browser tab, Stay after Back and then a second way out, both held while the dot's popover asks, puts the address back on the brain", async () => {
    window.history.replaceState(null, '', '/acme');
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain(history, { withDot: true });
    await screen.findByText('Workspace home');
    act(() => {
      void router.navigate({
        to: '/$workspace/$brain',
        params: { workspace: 'acme', brain: 'field-notes' },
      });
    });
    await screen.findByText('In the brain');

    act(() => window.history.back());
    await screen.findByTestId('sync-status-leave-request');
    expect(window.location.pathname).toBe('/acme');
    expect(router.state.location.pathname).toBe('/acme/field-notes');
    const [askedAboutBack] = currentLeaveRequests();
    act(() => {
      void router.navigate({ to: '/$workspace', params: { workspace: 'beta' } });
    });
    await waitFor(() => expect(currentLeaveRequests()).not.toContain(askedAboutBack));
    const card = await screen.findByTestId('sync-status-leave-request');
    await userEvent.click(within(card).getByRole('button', { name: 'Stay' }));

    await waitFor(() => expect(window.location.pathname).toBe('/acme/field-notes'));
    expect(router.state.location.pathname).toBe('/acme/field-notes');
    expect(screen.getByText('In the brain')).toBeTruthy();
  });

  test.each([
    ['the question about that Back', false],
    ['the question about a later way out', true],
  ] as const)(
    "in a browser tab, after a held Back and then a Forward back into the brain, Stay on %s still lets the next Back ask in the dot's popover",
    async (_which, askAboutLaterWayOut) => {
      window.history.replaceState(null, '', '/acme');
      const history = createBrowserHistory();
      onTestFinished(() => {
        history.destroy();
        window.history.replaceState(null, '', '/');
      });
      recordBrainBeingSetUp();
      notePendingWriting(ACCOUNT, BRAIN);
      const router = renderInBrain(history, { withDot: true });
      await screen.findByText('Workspace home');
      act(() => {
        void router.navigate({
          to: '/$workspace/$brain',
          params: { workspace: 'acme', brain: 'field-notes' },
        });
      });
      await screen.findByText('In the brain');

      act(() => window.history.back());
      await screen.findByTestId('sync-status-leave-request');
      expect(window.location.pathname).toBe('/acme');
      const [askedAboutBack] = currentLeaveRequests();
      const beforeForward = router.history.location;
      act(() => window.history.forward());
      await waitFor(() => expect(router.history.location).not.toBe(beforeForward));
      expect(window.location.pathname).toBe('/acme/field-notes');
      if (askAboutLaterWayOut) {
        act(() => {
          void router.navigate({ to: '/$workspace', params: { workspace: 'beta' } });
        });
        await waitFor(() => expect(currentLeaveRequests()).not.toContain(askedAboutBack));
      }
      const card = await screen.findByTestId('sync-status-leave-request');
      await userEvent.click(within(card).getByRole('button', { name: 'Stay' }));
      await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());

      act(() => window.history.back());

      await screen.findByTestId('sync-status-leave-request');
      expect(window.location.pathname).toBe('/acme');
      expect(router.state.location.pathname).toBe('/acme/field-notes');
    },
  );

  test('asks before leaving with writing the brain has not received, and Stay keeps you there', async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain();

    await leaveForHome(router);
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Leave before your writing reaches Field notes?',
    });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Stay' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByText('In the brain')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/acme/field-notes');
  });

  test('still asks once setup is done but the writing has not synced, without saying it is being set up', async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    markPendingBrainReady(ACCOUNT, BRAIN);
    const router = renderInBrain();

    await leaveForHome(router);
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Leave before your writing reaches Field notes?',
    });

    expect(confirm.textContent).toContain("Your writing hasn't reached Field notes yet.");
    expect(confirm.textContent).not.toContain('being set up');
  });

  test('Leave goes where you were heading', async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain();

    await leaveForHome(router);
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Leave before your writing reaches Field notes?',
    });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Leave' }));

    expect(await screen.findByText('Workspace home')).toBeTruthy();
  });

  test('moving within the brain does not ask', async () => {
    recordBrainBeingSetUp();
    notePendingWriting(ACCOUNT, BRAIN);
    const router = renderInBrain();
    await screen.findByText('In the brain');

    act(() => {
      void router.navigate({
        href: '/acme/field-notes/settings',
      });
    });

    expect(await screen.findByText('Brain settings')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('leaves without asking before anything is written', async () => {
    recordBrainBeingSetUp();
    const router = renderInBrain();

    await leaveForHome(router);

    expect(await screen.findByText('Workspace home')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('holds no navigation blocker while nothing is written, so in-place switches are not delayed, and holds one once writing is waiting', async () => {
    recordBrainBeingSetUp();
    const history = createMemoryHistory({ initialEntries: ['/acme/field-notes'] });
    const block = vi.spyOn(history, 'block');
    renderInBrain(history);
    await screen.findByText('In the brain');

    await act(async () => {});
    expect(block).not.toHaveBeenCalled();

    act(() => notePendingWriting(ACCOUNT, BRAIN));

    await waitFor(() => expect(block).toHaveBeenCalledTimes(1));
  });
});
