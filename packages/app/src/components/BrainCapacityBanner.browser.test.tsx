import {
  parseCloudBrainId,
  parseCloudServer,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { Activity, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BrainSettingsDialogOpener } from '@/cloud-web/BrainSettingsDialogOpener';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { installShellClients } from '@/cloud-web/shell-data';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
  VIEW_ONLY_ACCESS,
} from '@/lib/brain-capabilities';
import type { BrainSpace } from '@/lib/brain-capacity-notice';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import {
  markDocRefusedForStorage,
  resetBrainStorageStoreForTests,
} from '@/lib/brain-storage-store';
import { queryClient } from '@/lib/data/query-client';
import { invalidateChannelResources } from '@/lib/data/resource';
import { bindSystemChannel, type SystemChannelBinding } from '@/lib/system-channel-liveness';
import { BrainSettingsOpenerContext, type OpenBrainSettings } from '@/settings/open-brain-settings';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainCapacityBanner } from './BrainCapacityBanner';
import { BrainCapacityMeter } from './BrainCapacityMeter';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
  unmountBannerToasts,
} from './header-banner-toast.test-helper';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const DISMISSAL_BASE = 'capacity-warning-dismissed-v1';
const GB = 1_000_000_000;
const MINUTE = 60_000;
const WARNING = 'project-capacity-warning-banner';
const FULL = 'project-capacity-full-banner';
const METER = 'project-capacity-meter';

type SpaceRoute =
  | { readonly kind: 'answer'; readonly body: BrainSpace }
  | { readonly kind: 'fail' };

const control: { space: SpaceRoute } = { space: { kind: 'fail' } };
const fetchMock = vi.fn<typeof fetch>();
let runnerUrl: string;
let systemChannel: SystemChannelBinding | null = null;
let cloudWebMark: HTMLMetaElement | null = null;

function space(state: BrainSpace['state'], usedBytes: number): BrainSpace {
  return {
    state,
    usedBytes,
    sampledAt: '2026-11-08T12:00:00.000Z',
    stopBytes: 9.5 * GB,
    warnAtBytes: 8.5 * GB,
    resumeBelowBytes: state === 'ok' ? null : 8 * GB,
  };
}

function serve(body: BrainSpace): void {
  control.space = { kind: 'answer', body };
}

function pathOf(input: RequestInfo | URL): string {
  const address = input instanceof Request ? input.url : String(input);
  return new URL(address, window.location.origin).pathname;
}

async function answer(input: RequestInfo | URL): Promise<Response> {
  if (!pathOf(input).endsWith(`/brains/${BRAIN_ID}/space`))
    return Response.json(
      { defined: false, code: 'NOT_FOUND', message: 'No route' },
      { status: 404 },
    );
  if (control.space.kind === 'fail')
    return Response.json(
      { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Space read failed' },
      { status: 500 },
    );
  return Response.json(control.space.body);
}

const spaceReads = () =>
  fetchMock.mock.calls.filter(([input]) => pathOf(input).endsWith('/space')).length;

async function settleReads(reads: number): Promise<void> {
  await waitFor(() => expect(spaceReads()).toBe(reads));
  await act(async () => {
    await Promise.allSettled(fetchMock.mock.results.map((result) => result.value));
  });
  await act(async () => {});
  await settleBannerToasts();
}

async function settleQueries(): Promise<void> {
  await act(async () => {});
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await settleBannerToasts();
}

function openCloudBrainAs(brainId: string, role: BrainRole): void {
  openCloudBrainWith(brainId, brainPrincipalFor(role));
}

function openCloudBrainWith(
  rawBrainId: string,
  principal: ReturnType<typeof brainPrincipalFor> | null,
  accountId = principal?.id ?? 'file-guest',
): void {
  const server = parseCloudServer(location.origin);
  const brainId = parseCloudBrainId(rawBrainId);
  if (server === undefined || brainId === undefined) throw new Error('not a Cloud brain');
  cloudWebMark ??= markPageAsCloudWeb();
  installShellClients();
  history.replaceState(history.state, '', `/projects/${rawBrainId}/`);
  setBrowserBrainId(rawBrainId);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId },
      workspaceId: 'wsp_1',
      brainId,
    },
    name: 'Notes',
  });
  if (principal !== null) bindBrowserBrainPrincipal(principal);
}

function openBrainAs(role: BrainRole): void {
  openCloudBrainAs(BRAIN_ID, role);
}

const openBrainSettings = vi.fn<OpenBrainSettings>();

function capacityPage(banner: ReactElement): ReactElement {
  return (
    <>
      <BannerToaster />
      <BrainSettingsOpenerContext value={openBrainSettings}>{banner}</BrainSettingsOpenerContext>
    </>
  );
}

function renderBanner(banner: ReactElement = <BrainCapacityBanner />) {
  return renderWithI18n(capacityPage(banner));
}

function signalCapacity(): void {
  act(() => invalidateChannelResources(['capacity']));
}

const dismissals = () =>
  Object.keys(localStorage).filter((key) => storageNameBase(key) === DISMISSAL_BASE);

function clearDismissals(): void {
  for (const key of dismissals()) localStorage.removeItem(key);
}

function reopenWindow(): void {
  unmountBannerToasts();
  queryClient.clear();
  fetchMock.mockClear();
}

async function dismissWarning(): Promise<void> {
  await userEvent.click(closeToastButton(await screen.findByTestId(WARNING)));
  await waitFor(() => expect(screen.queryByTestId(WARNING)).toBeNull());
}

beforeEach(() => {
  runnerUrl = location.href;
  control.space = { kind: 'fail' };
  clearDismissals();
  fetchMock.mockReset().mockImplementation(answer);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await closeBannerToasts();
  systemChannel?.release();
  systemChannel = null;
  vi.useRealTimers();
  queryClient.clear();
  resetBrainStorageStoreForTests();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  cloudWebMark?.remove();
  cloudWebMark = null;
  clearDismissals();
  history.replaceState(history.state, '', runnerUrl);
  vi.unstubAllGlobals();
});

describe('who sees the capacity banner', () => {
  test.each(['owner', 'editor'] as const)(
    'an %s sees the warning with the percent used',
    async (role) => {
      serve(space('near_full', 8.5 * GB));
      openBrainAs(role);

      renderBanner();

      const banner = await screen.findByTestId(WARNING);
      expect(banner.dataset.type).toBe('warning');
      expect(banner.textContent).toBe(
        'This brain is 89% full. To free space, delete pages you no longer need and empty the trash, or move new work to another brain.Open trash',
      );
      expect(spaceReads()).toBe(1);
    },
  );

  test('a viewer makes no space read and sees nothing', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('viewer');

    renderBanner();
    await settleQueries();
    signalCapacity();
    await settleQueries();

    expect(spaceReads()).toBe(0);
    expect(screen.queryByTestId(WARNING)).toBeNull();
    expect(screen.queryByTestId(FULL)).toBeNull();
  });

  test('an editor in a read-only workspace makes no space read and sees nothing', async () => {
    serve(space('full', 9.6 * GB));
    openCloudBrainWith(BRAIN_ID, brainPrincipalInReadOnlyWorkspace('editor'));

    renderBanner();
    await settleQueries();
    signalCapacity();
    await settleQueries();

    expect(spaceReads()).toBe(0);
    expect(screen.queryByTestId(WARNING)).toBeNull();
    expect(screen.queryByTestId(FULL)).toBeNull();
  });

  test('a file guest whose entry access is view-only makes no space read and sees nothing', async () => {
    serve(space('full', 9.6 * GB));
    openCloudBrainWith(BRAIN_ID, null);
    setBrowserBrainEntryAccess(VIEW_ONLY_ACCESS);

    renderBanner();
    await settleQueries();

    expect(spaceReads()).toBe(0);
    expect(screen.queryByTestId(FULL)).toBeNull();
  });

  test('a local brain makes no space read', async () => {
    serve(space('full', 9.6 * GB));
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('owner'));

    renderBanner();
    await settleQueries();

    expect(spaceReads()).toBe(0);
    expect(screen.queryByTestId(FULL)).toBeNull();
  });
});

describe('the full banner', () => {
  test('tells the editor how to recover', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('editor');

    renderBanner();

    const banner = await screen.findByTestId(FULL);
    expect(banner.dataset.type).toBe('error');
    expect(banner.textContent).toBe(
      "This brain is full. Keep this window open so you don't lose unsaved changes. Delete pages and empty the trash to free space, or start a new brain for more room.Open trash",
    );
  });

  test('stays hidden once dismissed until the window reloads', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('editor');
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <BrainCapacityBanner />
      </Activity>
    );
    const view = renderBanner(page('visible'));
    const banner = await screen.findByTestId(FULL);

    await userEvent.click(closeToastButton(banner));
    await waitFor(() => expect(screen.queryByTestId(FULL)).toBeNull());
    signalCapacity();
    await settleReads(2);
    expect(screen.queryByTestId(FULL)).toBeNull();
    view.rerender(capacityPage(page('hidden')));
    await settleBannerToasts();
    view.rerender(capacityPage(page('visible')));
    await settleBannerToasts();
    expect(screen.queryByTestId(FULL)).toBeNull();
    expect(dismissals()).toHaveLength(0);

    reopenWindow();
    renderBanner();

    expect(await screen.findByTestId(FULL)).toBeTruthy();
  });

  test('comes back after a dismissal once the brain has room and fills again', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('editor');
    renderBanner();
    const banner = await screen.findByTestId(FULL);
    await userEvent.click(closeToastButton(banner));
    await waitFor(() => expect(screen.queryByTestId(FULL)).toBeNull());

    serve(space('ok', 7 * GB));
    signalCapacity();
    await settleReads(2);
    serve(space('full', 9.6 * GB));
    signalCapacity();

    expect(await screen.findByTestId(FULL)).toBeTruthy();
  });

  test('shows after a save is refused for storage when the space read has failed', async () => {
    openBrainAs('editor');

    renderBanner();
    await settleReads(1);
    expect(screen.queryByTestId(FULL)).toBeNull();

    act(() => markDocRefusedForStorage('notes.md'));

    expect(await screen.findByTestId(FULL)).toBeTruthy();
  });

  test('a refused save does not override an answer that the brain has room', async () => {
    serve(space('ok', 2 * GB));
    openBrainAs('editor');

    renderBanner();
    await settleReads(1);
    act(() => markDocRefusedForStorage('notes.md'));
    await settleBannerToasts();

    expect(screen.queryByTestId(FULL)).toBeNull();
  });
});

async function mountBrainPage(leaveToWorkspace: Promise<void> = Promise.resolve()) {
  function BrainPage() {
    const { workspace, brain } = useParams({ strict: false });
    if (workspace === undefined || brain === undefined) throw new Error('no brain address');
    return (
      <BrainSettingsDialogOpener workspace={workspace} brain={brain}>
        <BrainCapacityBanner />
      </BrainSettingsDialogOpener>
    );
  }
  const root = createRootRoute({ component: Outlet });
  const routeTree = root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/$brain/',
      validateSearch: brainSettingsSearch,
      component: BrainPage,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/$workspace/',
      beforeLoad: () => leaveToWorkspace,
      component: () => <h1>Workspace home</h1>,
    }),
  ]);
  window.history.replaceState(null, '', '/acme/notes/');
  const history = createBrowserHistory();
  onTestFinished(() => history.destroy());
  const router = createRouter({ routeTree, history, trailingSlash: 'preserve' });
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <RouterProvider router={router} />
      </>,
    );
  });
  return { router, history };
}

describe('opening the trash', () => {
  test.each([
    { state: 'near_full', testId: WARNING, body: space('near_full', 8.5 * GB) },
    { state: 'full', testId: FULL, body: space('full', 9.6 * GB) },
  ])(
    'on the Cloud web app, the $state banner opens the brain’s Trash settings over the brain, and Back closes them',
    async ({ testId, body }) => {
      serve(body);
      openBrainAs('editor');
      const { router, history } = await mountBrainPage();
      const banner = await screen.findByTestId(testId);

      await userEvent.click(within(banner).getByRole('button', { name: 'Open trash' }));

      await waitFor(() => expect(router.state.location.searchStr).toBe('?settings=trash'));
      expect(router.state.location.pathname).toBe('/acme/notes/');
      expect(router.state.location.hash).toBe('');

      await act(async () => {
        history.back();
      });
      await waitFor(() => expect(router.state.location.searchStr).toBe(''));
      expect(router.state.location.pathname).toBe('/acme/notes/');
      await screen.findByTestId(testId);
    },
  );
});

describe('opening the trash while the person leaves the brain', () => {
  test('keeps the person on their way to a place with no loading screen', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('editor');
    const leave = Promise.withResolvers<void>();
    const { router } = await mountBrainPage(leave.promise);
    const banner = await screen.findByTestId(FULL);
    const openTrash = within(banner).getByRole('button', { name: 'Open trash' });

    act(() => {
      void router.navigate({ to: '/acme' });
    });
    await waitFor(() => expect(window.location.pathname).toBe('/acme'));
    expect(screen.getByTestId(FULL)).toBe(banner);

    await userEvent.click(openTrash);
    await act(async () => {
      leave.resolve();
    });

    await screen.findByRole('heading', { name: 'Workspace home' });
    expect(router.state.location.pathname).toBe('/acme');
    expect(router.state.location.searchStr).toBe('');
  });
});

describe('dismissing the warning', () => {
  test('keeps it hidden after the window reopens while the brain stays near full', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await dismissWarning();
    expect(dismissals()).toHaveLength(1);

    reopenWindow();
    serve(space('near_full', 9 * GB));
    renderBanner();
    await settleReads(1);

    expect(screen.queryByTestId(WARNING)).toBeNull();
  });

  test.each([
    { between: 'full', body: space('full', 9.6 * GB), full: true },
    { between: 'below the warning', body: space('ok', 7 * GB), full: false },
  ])('brings it back once the brain goes $between and near full again', async ({ body, full }) => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await dismissWarning();

    serve(body);
    signalCapacity();
    await settleReads(2);
    expect(screen.queryByTestId(WARNING)).toBeNull();
    expect(screen.queryByTestId(FULL) !== null).toBe(full);
    expect(dismissals()).toHaveLength(0);

    serve(space('near_full', 9 * GB));
    signalCapacity();

    expect((await screen.findByTestId(WARNING)).textContent).toContain('This brain is 94% full.');
  });

  test('hides it in another tab of the same browser as soon as one tab dismisses it', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await dismissWarning();
    const [key] = dismissals();
    const value = localStorage.getItem(key);

    reopenWindow();
    localStorage.removeItem(key);
    renderBanner();
    await screen.findByTestId(WARNING);
    localStorage.setItem(key, value ?? '');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key, newValue: value, storageArea: localStorage }),
      );
    });

    await waitFor(() => expect(screen.queryByTestId(WARNING)).toBeNull());
  });

  test('holds only for the brain that dismissed it', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await dismissWarning();

    reopenWindow();
    const other = '98765432-9876-4876-8876-987654321098';
    openCloudBrainAs(other, 'editor');
    fetchMock.mockImplementation(async (input) =>
      pathOf(input).endsWith(`/brains/${other}/space`)
        ? Response.json(space('near_full', 8.5 * GB))
        : answer(input),
    );
    renderBanner();

    expect(await screen.findByTestId(WARNING)).toBeTruthy();
  });
});

describe('keeping the banner current', () => {
  test('a capacity signal re-reads the space once and updates the banner, and other signals do not', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await screen.findByTestId(WARNING);

    serve(space('full', 9.6 * GB));
    act(() => invalidateChannelResources(['files', 'graph']));
    await settleQueries();
    expect(spaceReads()).toBe(1);

    signalCapacity();
    await screen.findByTestId(FULL);
    await settleReads(2);
    await waitFor(() => expect(screen.queryByTestId(WARNING)).toBeNull());
  });

  test('returning to the tab after the system channel re-synced re-reads the space', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    systemChannel = bindSystemChannel(() => true);
    systemChannel.live();
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner();
    await screen.findByTestId(WARNING);
    serve(space('full', 9.6 * GB));

    vi.setSystemTime(Date.now() + MINUTE);
    act(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
    await settleQueries();
    expect(spaceReads()).toBe(1);

    vi.setSystemTime(Date.now() + MINUTE);
    systemChannel.live();
    act(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));

    await screen.findByTestId(FULL);
    await settleReads(2);
  });
});

describe('the sidebar storage meter', () => {
  test('shows how full a near-full brain is, with no way to dismiss it', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');

    renderWithI18n(<BrainCapacityMeter />);

    const meter = await screen.findByRole('meter', { name: 'Storage almost full' });
    expect(meter.getAttribute('aria-valuenow')).toBe('89');
    expect(meter.getAttribute('aria-valuetext')).toBe('89% full');
    expect(within(meter).getByText('89% full')).toBeTruthy();
    expect(within(screen.getByTestId(METER)).queryByRole('button')).toBeNull();
  });

  test('says a full brain is not saving', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('editor');

    renderWithI18n(<BrainCapacityMeter />);

    const meter = await screen.findByRole('meter', { name: 'Storage full' });
    expect(meter.getAttribute('aria-valuenow')).toBe('100');
    expect(meter.getAttribute('aria-valuetext')).toBe('Not saving');
  });

  test('stays after the banner is dismissed and goes once the brain is below the warning', async () => {
    serve(space('near_full', 8.5 * GB));
    openBrainAs('editor');
    renderBanner(
      <>
        <BrainCapacityBanner />
        <BrainCapacityMeter />
      </>,
    );
    await dismissWarning();
    expect(screen.getByTestId(METER)).toBeTruthy();

    serve(space('ok', 7 * GB));
    signalCapacity();
    await settleReads(2);

    expect(screen.queryByTestId(METER)).toBeNull();
  });

  test('a viewer sees no meter', async () => {
    serve(space('full', 9.6 * GB));
    openBrainAs('viewer');

    renderWithI18n(<BrainCapacityMeter />);
    await settleQueries();

    expect(spaceReads()).toBe(0);
    expect(screen.queryByTestId(METER)).toBeNull();
  });
});
