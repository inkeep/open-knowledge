import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { type InfiniteData, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { COMMENT_REVEAL_WAIT_MS } from '@/comments/reveal-timing';
import {
  emitOpenThread,
  getThreadCardFocusRequest,
  requestThreadCardFocus,
} from '@/comments/thread-bus';
import { V1CommentsPanel } from '@/comments/V1CommentsPanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId, setControlPlaneLinks } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { setInboxUnreadOnly } from './inbox-unread-preference';
import { NotificationBell } from './NotificationBell';
import {
  brainWorkspaceOptions,
  markNotificationsRead,
  NOTIFICATIONS_READ_CHANNEL,
  notificationKeys,
} from './notification-queries';
import {
  agentCredit,
  BRAIN_ID,
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  notification,
  personCredit,
  threadIdFor,
  unreadNotifications,
  WORKSPACE_ID,
} from './notifications-api.test-helper';
import { connectNotifications, type NotificationListAnswer } from './notifications-client';
import { useHostedWorkspaceInbox } from './use-hosted-notifications';

let principal: { id: string; display_name: string; display_email: string } | null = null;

const shown = vi.spyOn(toast, 'show');
const errorNotices = () =>
  shown.mock.calls.flatMap(([notice]) => (notice.tone === 'error' ? [notice.title] : []));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ principal }),
}));

const LONG_TITLE =
  'Quarterly planning notes for the platform, design and research teams, including every open question raised during the review';
const SPECS = '98765432-9876-4876-8876-987654321098';
const SPECS_ORIGIN = `https://cloud.example.com/projects/${SPECS}`;
const OTHER_WORKSPACE = 'ws_elsewhere';
const UNKNOWN_BRAIN = '00000000-0000-4000-8000-000000000000';
const BRAIN_PATH = `/projects/${BRAIN_ID}/`;
const BRAIN_READ = /^\/v1\/brains\/[^/?]+$/;
const MINUTE = 60_000;
const PAGE = 50;

let api: NotificationsApiFake;
let runnerUrl: string;

function brainReadIndexes(): number[] {
  return vi
    .mocked(fetch)
    .mock.calls.flatMap(([input], index) =>
      BRAIN_READ.test(new URL(String(input), location.href).pathname) ? [index] : [],
    );
}

async function brainReadStatuses(): Promise<number[]> {
  const results = vi.mocked(fetch).mock.results;
  const reads = brainReadIndexes().flatMap((index) => {
    const result = results[index];
    return result === undefined ? [] : [result.value as Promise<Response>];
  });
  return Promise.all(reads.map(async (read) => (await read).status));
}

async function settleRequests(): Promise<void> {
  await act(async () => {
    await Promise.allSettled(vi.mocked(fetch).mock.results.map((result) => result.value));
  });
}

function refreshNotifications(): void {
  void queryClient.invalidateQueries({ queryKey: notificationKeys('account-sam').all });
}

function listenToReads() {
  const channel = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
  const received: unknown[] = [];
  const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
  channel.onmessage = (event: MessageEvent<unknown>) => {
    received.push(event.data);
    for (const waiter of waiters) if (received.length >= waiter.count) waiter.resolve();
  };
  return {
    received,
    reach: (count: number) =>
      new Promise<void>((resolve) => {
        if (received.length >= count) resolve();
        else waiters.push({ count, resolve });
      }),
    close: () => channel.close(),
  };
}

function held(): { readonly hold: () => Promise<void>; readonly release: () => void } {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  return { hold: () => gate, release: () => release() };
}

const heldResponses = new Set<() => void>();

function heldResponse() {
  const gate = held();
  heldResponses.add(gate.release);
  return gate;
}

function returnToWindow(): void {
  expect(document.visibilityState).toBe('visible');
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function showCloudBrainInDesktopWindow(
  server: CloudServer,
  bridge: Record<string, unknown> = {},
): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: {}, ...bridge },
  });
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-sam' },
      workspaceId: WORKSPACE_ID,
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Notes',
  });
}

function installDesktopCloudWindow() {
  showCloudBrainInDesktopWindow(issued(parseCloudServer('https://cloud.example.test')));
}

const DESKTOP_CLOUD_SERVER = issued(parseCloudServer('https://cloud.example.com'));

function asDesktopBrainWindow(land: (target: WindowTarget) => Promise<void> = async () => {}) {
  const spy = vi.fn(land);
  showCloudBrainInDesktopWindow(DESKTOP_CLOUD_SERVER, {
    landing: { land: spy },
  });
  return spy;
}

function useWorkspaceCounts(): void {
  api = installNotificationsApi();
  api.brains = [
    ...api.brains,
    {
      brainId: SPECS,
      workspaceId: WORKSPACE_ID,
      name: 'Specs',
      alias: 'specs',
      origin: SPECS_ORIGIN,
    },
  ];
  asDesktopBrainWindow();
}

function seedLongInbox(): void {
  installDesktopCloudWindow();
  api.items = [
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-long') },
      title: LONG_TITLE,
      eventName: 'comment_mention',
      count: 4,
      actors: [
        personCredit({ userId: 'user_alexandra_0000000000000000', name: 'Alexandra Montgomery' }),
        agentCredit({ userId: 'user_priya_00000000000000000000', name: 'Priyanka Venkataraman' }),
        personCredit({ userId: 'user_dana_000000000000000000000', name: 'Dana Whitfield' }),
      ],
    }),
    ...Array.from({ length: 24 }, (_, index) =>
      inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor(`thread-${index}`) },
        latestAt: Date.now() - (index + 10) * 60_000,
      }),
    ).flat(),
  ];
}

function openAsBrainPage(): void {
  history.replaceState(history.state, '', BRAIN_PATH);
  setBrowserBrainId(BRAIN_ID);
  setControlPlaneLinks({
    workspaceId: WORKSPACE_ID,
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
}

function HostedBell() {
  return <NotificationBell inbox={useHostedWorkspaceInbox()} />;
}

function renderBell() {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <HostedBell />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function renderInHeaderCorner() {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <div className="fixed inset-x-0 top-0 flex h-12 items-center justify-end px-3">
          <HostedBell />
        </div>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function entryLinks(popover: HTMLElement): HTMLElement[] {
  return Array.from(popover.querySelectorAll<HTMLElement>('a[data-notification-entry]'));
}

async function openBell(): Promise<HTMLElement> {
  renderBell();
  await userEvent.click(await screen.findByTestId('notification-bell'));
  return screen.findByTestId('inbox-popover');
}

async function entryRows(): Promise<HTMLElement[]> {
  const popover = await screen.findByTestId('inbox-popover');
  await waitFor(() => expect(within(popover).getAllByRole('listitem').length).toBeGreaterThan(0));
  return Array.from(popover.querySelectorAll<HTMLElement>('[data-notification-entry]'));
}

async function entrySummaries(): Promise<string[]> {
  return (await entryRows()).map((row) => {
    const label = row.getAttribute('aria-label') ?? '';
    return label.slice(0, label.lastIndexOf(','));
  });
}

function markReadButtons(): HTMLElement[] {
  return within(screen.getByTestId('inbox-popover')).getAllByRole('button', {
    name: 'Mark as read',
  });
}

async function clickMarkRead(button: HTMLElement | undefined): Promise<void> {
  const row = button?.parentElement?.querySelector<HTMLElement>('[data-notification-entry]');
  if (button === undefined || row === null || row === undefined)
    throw new Error('the Mark as read button has no entry beside it');
  await userEvent.hover(row);
  await userEvent.click(button);
}

async function pressWithLateFrame(
  control: HTMLElement | undefined,
  press: (control: HTMLElement) => Promise<void>,
): Promise<void> {
  if (control === undefined) throw new Error('there is no control to press');
  const frames: FrameRequestCallback[] = [];
  let frameId = 0;
  const animation = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback);
    return ++frameId;
  });
  onTestFinished(() => animation.mockRestore());
  await press(control);
  await waitFor(() => expect(control.isConnected).toBe(false));
  animation.mockRestore();
  for (const frame of frames) frame(performance.now());
}

function bellLabel(): string | null {
  return screen.getByTestId('notification-bell').getAttribute('aria-label');
}

const THREAD_A = { kind: 'thread', threadId: threadIdFor('thread-a'), brainId: BRAIN_ID };
const THREAD_B = { kind: 'thread', threadId: threadIdFor('thread-b'), brainId: BRAIN_ID };

const ALEX_ID = 'user_alex_000000000000000000000';
const PRIYA_ID = 'user_priya_00000000000000000000';
const ALEX = personCredit({ userId: ALEX_ID, name: 'Alex' });
const PRIYA = personCredit({ userId: PRIYA_ID, name: 'Priya' });

beforeEach(() => {
  installShellClients();
  runnerUrl = location.href;
  principal = { id: 'account-sam', display_name: 'Sam', display_email: 'sam@example.com' };
  api = installNotificationsApi();
});

afterEach(async () => {
  for (const release of heldResponses) release();
  heldResponses.clear();
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  queryClient.clear();
  cleanup();
  setInboxUnreadOnly(false);
  vi.useRealTimers();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  emitOpenThread(null);
  toast.clearAll();
  shown.mockClear();
  vi.unstubAllGlobals();
  setControlPlaneLinks(null);
  setBrowserBrainId(null);
  history.replaceState(history.state, '', runnerUrl);
});

describe('the notifications bell in a real browser', () => {
  beforeEach(seedLongInbox);

  test('opens from the keyboard inside the viewport, with long entries kept to two lines', async () => {
    renderInHeaderCorner();
    const bell = await screen.findByRole('button', { name: 'Inbox (25 unread)' });
    const badge = within(bell).getByTestId('notification-count-badge');
    expect(badge.textContent).toBe('25');
    const bellBox = bell.getBoundingClientRect();
    const badgeBox = badge.getBoundingClientRect();
    expect(badgeBox.right).toBeLessThanOrEqual(window.innerWidth);
    expect(badgeBox.top).toBeGreaterThanOrEqual(0);
    expect(badgeBox.left).toBeGreaterThanOrEqual(bellBox.left);

    await userEvent.tab();
    expect(document.activeElement).toBe(bell);
    await waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe('Inbox'),
    );
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByTestId('inbox-popover');
    await waitFor(() => expect(entryLinks(dialog).length).toBeGreaterThan(1));
    await waitFor(() => expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull());

    await waitFor(() => {
      const box = dialog.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(window.innerWidth);
      expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
    });
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);

    const [longEntry, secondEntry] = entryLinks(dialog);
    if (longEntry === undefined) throw new Error('the list has no entries');
    const summary = within(longEntry).getByText(/Quarterly planning notes/).parentElement;
    if (summary === null) throw new Error('the summary is missing');
    const lineHeight = Number.parseFloat(getComputedStyle(summary).lineHeight);
    expect(summary.scrollHeight).toBeGreaterThan(lineHeight * 2);
    expect(summary.getBoundingClientRect().height).toBeLessThanOrEqual(lineHeight * 2 + 1);

    longEntry?.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(secondEntry);
    expect(getComputedStyle(secondEntry as HTMLElement).boxShadow).not.toBe('none');
  });
});

describe('read state in a real browser', () => {
  beforeEach(seedLongInbox);

  test('opening an entry follows its thread link, drops the count at once and tells the other tabs', async () => {
    const notificationIds = api.items.slice(0, 1).map(({ id }) => id);
    const otherTab = listenToReads();
    try {
      renderInHeaderCorner();
      const bell = await screen.findByRole('button', { name: 'Inbox (25 unread)' });
      await userEvent.click(bell);
      const popover = await screen.findByTestId('inbox-popover');
      await waitFor(() => expect(entryLinks(popover).length).toBeGreaterThan(0));
      await settleRequests();
      const countsBefore = api.countRequests.length;
      const [first] = entryLinks(popover);
      await userEvent.click(first as HTMLElement);
      expect(window.location.hash).toBe(`#/?thread=${threadIdFor('thread-long')}`);
      expect(bell.getAttribute('aria-label')).toBe('Inbox (24 unread)');
      await waitFor(() =>
        expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
      );
      await waitFor(() =>
        expect(otherTab.received).toEqual([{ accountId: 'account-sam', tab: expect.any(String) }]),
      );
      await waitFor(() => expect(api.countRequests.length).toBe(countsBefore + 1));
      await settleRequests();
      expect(bell.getAttribute('aria-label')).toBe('Inbox (24 unread)');
    } finally {
      otherTab.close();
    }
  });

  test("a read in another tab by this account refreshes the badge at once, and another account's reads do not", async () => {
    renderInHeaderCorner();
    await screen.findByRole('button', { name: 'Inbox (25 unread)' });
    await settleRequests();
    const requestsBefore = api.countRequests.length;
    const barrier = listenToReads();
    const otherTab = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
    try {
      otherTab.postMessage({ accountId: 'account-priya' });
      await barrier.reach(1);
      await settleRequests();
      expect(api.countRequests.length).toBe(requestsBefore);

      api.items = unreadNotifications(3);
      otherTab.postMessage({ accountId: 'account-sam' });
      await barrier.reach(2);
      await screen.findByRole('button', { name: 'Inbox (3 unread)' });
      await settleRequests();
      expect(api.countRequests.length).toBe(requestsBefore + 1);
    } finally {
      otherTab.close();
      barrier.close();
    }
  });
});

describe('the brain window bell', () => {
  beforeEach(openAsBrainPage);

  test.each([
    { unread: 0, name: 'Inbox', badge: null, shown: 'no badge' },
    { unread: 12, name: 'Inbox (12 unread)', badge: '12', shown: 'the badge 12' },
    { unread: 99, name: 'Inbox (99 unread)', badge: '99', shown: 'the badge 99' },
    { unread: 120, name: 'Inbox (120 unread)', badge: '99+', shown: 'the badge 99+' },
  ])(
    'shows $unread unread notifications in the workspace as the name $name with $shown',
    async ({ unread, name, badge }) => {
      api.items = unreadNotifications(unread);
      renderBell();
      const bell = await screen.findByRole('button', { name });
      await waitFor(() => expect(api.countRequests.length).toBeGreaterThan(0));
      await settleRequests();
      expect(bell.getAttribute('aria-label')).toBe(name);
      expect(within(bell).queryByTestId('notification-count-badge')?.textContent ?? null).toBe(
        badge,
      );
    },
  );

  test('counts every brain in its workspace and nothing from other workspaces', async () => {
    useWorkspaceCounts();
    api.items = [
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
        brainId: SPECS,
      }),
      ...inboxRow({
        subject: { kind: 'brain', id: SPECS },
        brainId: SPECS,
        eventName: 'membership_added',
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-x') },
        workspaceId: OTHER_WORKSPACE,
        brainId: null,
      }),
    ];
    renderBell();
    expect(await screen.findByRole('button', { name: 'Inbox (3 unread)' })).toBeTruthy();
  });

  test('keeps the last good count when the count cannot be refreshed', async () => {
    api.items = unreadNotifications(2);
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    api.failCount = true;
    api.items = unreadNotifications(5);
    act(() => refreshNotifications());
    await waitFor(() => expect(api.countRequests.length).toBe(2));
    await settleRequests();
    expect(screen.getByRole('button', { name: 'Inbox (2 unread)' })).toBeTruthy();
  });

  test('shows the workspace count once a retry finds the workspace it could not look up', async () => {
    useWorkspaceCounts();
    api.failBrainReads = 1;
    api.items = [
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
        brainId: SPECS,
      }),
    ];
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (2 unread)' }, { timeout: 5_000 });
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entrySummaries()).toHaveLength(2));
  });

  test('does not retry a lookup the server refused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    setBrowserBrainId(UNKNOWN_BRAIN);
    const lookup = () =>
      queryClient.getQueryState(brainWorkspaceOptions('account-sam', UNKNOWN_BRAIN).queryKey);
    renderBell();
    await vi.waitFor(() => expect(lookup()?.status).toBe('error'));
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    expect(await brainReadStatuses()).toEqual([404]);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
    });
    await vi.waitFor(() =>
      expect({ status: lookup()?.status, fetching: lookup()?.fetchStatus }).toEqual({
        status: 'error',
        fetching: 'idle',
      }),
    );
    await settleRequests();
    expect(brainReadIndexes()).toHaveLength(1);
  });

  test('shows no bell while the workspace cannot be looked up', async () => {
    useWorkspaceCounts();
    api.failBrainReads = 10;
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    renderBell();
    await waitFor(() => expect(brainReadIndexes().length).toBeGreaterThan(0));
    await settleRequests();
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    expect(api.listRequests).toEqual([]);
  });

  test.each([
    ['in a hosted project once a person is signed in', () => {}, true],
    [
      'nowhere in a project that is not hosted',
      () => {
        history.replaceState(history.state, '', '/');
        setBrowserBrainId(null);
      },
      false,
    ],
    [
      'nowhere until a person is signed in',
      () => {
        principal = null;
      },
      false,
    ],
  ])('shows the bell %s', async (_where, arrange, present) => {
    api.items = unreadNotifications(3);
    arrange();
    renderBell();
    if (present) {
      expect(await screen.findByRole('button', { name: 'Inbox (3 unread)' })).toBeTruthy();
      return;
    }
    await act(async () => {});
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    expect(api.countRequests.length).toBe(0);
  });
});

describe('the inbox from a brain window', () => {
  beforeEach(openAsBrainPage);

  test('lists every brain in the workspace, naming who acted and where', async () => {
    useWorkspaceCounts();
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        eventName: 'comment_mention',
        count: 3,
        unreadCount: 2,
        latestAt: Date.now() - 5 * MINUTE,
        actors: [PRIYA, ALEX],
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
        brainId: SPECS,
        title: 'Launch plan',
        latestAt: Date.now() - 2 * 60 * MINUTE,
        actors: [agentCredit({ userId: PRIYA_ID, name: 'Priya' })],
      }),
    ];
    await openBell();
    await waitFor(async () =>
      expect(await entrySummaries()).toEqual([
        'Unread: Priya and Alex mentioned you in Roadmap, Notes',
        "Unread: Priya's Claude replied in Launch plan, Specs",
      ]),
    );
    expect(api.listRequests[0]).toEqual({
      workspaceId: WORKSPACE_ID,
      unread: false,
      cursor: null,
      limit: PAGE,
      includeTotalCount: false,
    });
    expect(screen.queryByRole('combobox', { name: 'Filter by brain' })).toBeNull();
  });

  test('shows placeholder rows while the first page loads, then says when there is nothing', async () => {
    const hold = held();
    api.holdList = hold.hold;
    await openBell();
    expect(screen.getByText('Loading notifications')).toBeTruthy();
    hold.release();
    expect(await screen.findByText('No notifications yet.')).toBeTruthy();
    await userEvent.click(screen.getByRole('switch', { name: 'Unread' }));
    expect(await screen.findByText("You're all caught up!")).toBeTruthy();
  });

  test('offers a retry when the list cannot load, and loads on retry', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    api.failList = true;
    await openBell();
    const alert = await screen.findByRole('alert', {}, { timeout: 5_000 });
    api.failList = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await entrySummaries()).toEqual(['Unread: Alex replied in Roadmap, Notes']);
  });

  test('loads the next page on request and stops offering more at the end', async () => {
    api.items = Array.from({ length: PAGE + 1 }, (_, index) =>
      inboxRow({
        subject: {
          kind: 'comment_thread',
          id: threadIdFor(`thread-${String(index).padStart(2, '0')}`),
        },
        latestAt: Date.now() - (index + 1) * MINUTE,
      }),
    ).flat();
    await openBell();
    expect(await entryRows()).toHaveLength(PAGE);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(async () => expect(await entryRows()).toHaveLength(PAGE + 1));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  test('keeps the list and says so when a refresh fails, then refreshes on retry', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    expect(await entryRows()).toHaveLength(1);
    api.failList = true;
    act(() => emitDocumentsChanged(['notifications']));
    expect(
      await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(await entryRows()).toHaveLength(1);
    api.failList = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("Couldn't refresh notifications.")).toBeNull());
  });

  test('a refresh keeps every page already loaded', async () => {
    api.items = Array.from({ length: PAGE + 5 }, (_, index) =>
      inboxRow({
        subject: {
          kind: 'comment_thread',
          id: threadIdFor(`thread-${String(index).padStart(2, '0')}`),
        },
        latestAt: Date.now() - (index + 1) * MINUTE,
      }),
    ).flat();
    await openBell();
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(async () => expect(await entryRows()).toHaveLength(PAGE + 5));
    const before = api.listRequests.length;
    act(() => emitDocumentsChanged(['notifications']));
    await waitFor(() => expect(api.listRequests.length).toBe(before + 2));
    expect(api.listRequests.slice(before).map((request) => request.cursor)).toEqual([
      null,
      expect.any(String),
    ]);
    expect(await entryRows()).toHaveLength(PAGE + 5);
  });

  test('shows an entry once when it moves onto the next page between loads', async () => {
    api.items = Array.from({ length: PAGE + 1 }, (_, index) =>
      inboxRow({
        subject: {
          kind: 'comment_thread',
          id: threadIdFor(`thread-${String(index).padStart(2, '0')}`),
        },
        latestAt: Date.now() - (index + 2) * MINUTE,
      }),
    ).flat();
    await openBell();
    expect(await entryRows()).toHaveLength(PAGE);
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-new') },
        latestAt: Date.now(),
      }),
      ...api.items,
    ];
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(async () => expect(await entryRows()).toHaveLength(PAGE + 1));
    const labels = (await entryRows()).map((row) => row.getAttribute('href'));
    expect(new Set(labels).size).toBe(labels.length);
  });

  test('a notification of a type this build does not know, from a newer server, shows without a link', async () => {
    const thisServer = fetch;
    const at = new Date(Date.now() - 5 * MINUTE).toISOString();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await thisServer(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname !== '/v1/me/notifications' || url.searchParams.get('limit') === '0')
        return answer;
      const page: { readonly items: readonly unknown[] } = await answer.json();
      return Response.json({
        ...page,
        items: [
          {
            id: 's-1:sam',
            eventName: 'survey_closed',
            workspaceId: WORKSPACE_ID,
            brainId: BRAIN_ID,
            title: 'Lunch poll',
            ...ALEX,
            createdAt: at,
            updatedAt: at,
            readAt: null,
            subject: { kind: 'survey', surveyId: 's-1' },
          },
          ...page.items,
        ],
      });
    });
    const popover = await openBell();
    await waitFor(() => expect(within(popover).getAllByRole('listitem')).toHaveLength(1));
    expect(within(popover).queryAllByRole('link')).toHaveLength(0);
    expect(within(popover).getByRole('listitem').textContent).toMatch(
      /^Unread: New activity in Lunch poll, Notes/,
    );
  });

  test('moves between entries with the arrow, Home and End keys', async () => {
    api.items = ['a', 'b', 'c'].flatMap((id, index) =>
      inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
        latestAt: Date.now() - (index + 1) * MINUTE,
      }),
    );
    await openBell();
    const rows = await entryRows();
    act(() => rows[0]?.focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows[1]);
    await userEvent.keyboard('{End}');
    expect(document.activeElement).toBe(rows[2]);
    await userEvent.keyboard('{Home}');
    expect(document.activeElement).toBe(rows[0]);
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rows[0]);
  });

  test('moves from a Mark as read button to the next and previous entries', async () => {
    api.items = ['a', 'b', 'c'].flatMap((id, index) =>
      inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
        latestAt: Date.now() - (index + 1) * MINUTE,
      }),
    );
    await openBell();
    const rows = await entryRows();
    const marks = markReadButtons();
    act(() => marks[1]?.focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows[2]);
    act(() => marks[1]?.focus());
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rows[0]);
  });

  test('arrow keys skip an entry that cannot be opened', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'document', id: '77777777-7777-4777-8777-777777777777' },
        latestAt: Date.now() - 2 * MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-c') },
        latestAt: Date.now() - 3 * MINUTE,
      }),
    ];
    await openBell();
    const rows = await entryRows();
    expect(rows).toHaveLength(2);
    act(() => rows[0]?.focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows[1]);
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rows[0]);
  });

  test('announces a second arrival of the same size again', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    await entryRows();
    const status = within(screen.getByTestId('inbox-popover')).getByRole('status');
    const start = Date.now();
    for (const [index, id] of ['first', 'second'].entries()) {
      const before = status.firstElementChild;
      api.items = [
        ...inboxRow({
          subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
          latestAt: start + (index + 1) * 60_000,
        }),
        ...api.items,
      ];
      act(() => emitDocumentsChanged(['notifications']));
      await waitFor(() => expect(status.firstElementChild).not.toBe(before));
      expect(status.textContent).toBe('1 new notification');
    }
  });

  test('announces entries that arrive while it is open', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    await entryRows();
    const status = within(screen.getByTestId('inbox-popover')).getByRole('status');
    expect(status.textContent).toBe('');
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-new') },
        latestAt: Date.now() - MINUTE,
      }),
      ...api.items,
    ];
    act(() => emitDocumentsChanged(['notifications']));
    await waitFor(() => expect(status.textContent).toBe('1 new notification'));
    expect(await entryRows()).toHaveLength(2);
  });

  test('counts each notification that arrives, so three replies on a listed thread are three', async () => {
    const thread = { kind: 'comment_thread', id: threadIdFor('thread-a') } as const;
    api.items = inboxRow({ subject: thread });
    await openBell();
    await entryRows();
    const status = within(screen.getByTestId('inbox-popover')).getByRole('status');
    api.items = [
      ...inboxRow({ subject: thread, count: 3, unreadCount: 3, latestAt: Date.now() - MINUTE }),
      ...api.items,
    ];
    act(() => emitDocumentsChanged(['notifications']));
    await waitFor(() => expect(status.textContent).not.toBe(''));
    expect(status.textContent).toBe('3 new notifications');
    expect(await entryRows()).toHaveLength(1);
  });
});

describe('opening an entry', () => {
  beforeEach(openAsBrainPage);

  test('a thread in this brain opens in place, is marked read, and closes the inbox', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    const [link] = await entryRows();
    expect(link?.getAttribute('href')).toBe(`#/?thread=${threadIdFor('thread-a')}`);
    const notificationIds = api.items.map(({ id }) => id);
    link?.addEventListener('click', (event) => event.preventDefault());
    await userEvent.click(link as HTMLElement);
    await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
    );
  });

  test('a thread in another brain of the workspace opens in its own window, then is marked read', async () => {
    useWorkspaceCounts();
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
      brainId: SPECS,
    });
    const notificationIds = api.items.map(({ id }) => id);
    const land = asDesktopBrainWindow();
    await openBell();
    const [row] = await entryRows();
    expect(row?.tagName).toBe('BUTTON');
    await userEvent.click(row as HTMLElement);
    expect(land).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'notice',
        account: expect.objectContaining({ server: DESKTOP_CLOUD_SERVER }),
        workspaceId: WORKSPACE_ID,
        brainId: SPECS,
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
      }),
    );
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
    );
  });

  test('a thread in another brain that main cannot land says so and stays unread', async () => {
    useWorkspaceCounts();
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
      brainId: SPECS,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    asDesktopBrainWindow(() => Promise.reject(new Error('main refused the target')));
    await openBell();
    const [row] = await entryRows();
    await userEvent.click(row as HTMLElement);
    await waitFor(() => expect(errorNotices()).toContain('Failed to open brain.'));
    expect(api.markReadBodies).toEqual([]);
  });

  test('a shared file names who shared it and opens nothing, not the brain root', async () => {
    useWorkspaceCounts();
    api.items = [
      ...inboxRow({
        subject: { kind: 'document', id: '00000000-0000-4000-8000-0000000000d1' },
        brainId: SPECS,
        title: 'Q4 roadmap',
        eventName: 'document_shared',
      }),
    ];
    const land = asDesktopBrainWindow();
    const popover = await openBell();
    await waitFor(() => expect(within(popover).getAllByRole('listitem')).toHaveLength(1));
    const row = within(popover).getByRole('listitem');
    expect(row.textContent).toMatch(/shared Q4 roadmap with you/);
    await userEvent.click(row.querySelector<HTMLElement>('[data-notification-entry]') ?? row);
    expect(land).not.toHaveBeenCalled();
    expect(api.markReadBodies).toEqual([]);
  });

  test('a workspace notification links to the workspace on the Cloud origin, in a new tab', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'workspace', id: WORKSPACE_ID },
        brainId: null,
        title: 'Notes team',
        eventName: 'membership_added',
      }),
    ];
    await openBell();
    const [link] = await entryRows();
    expect(link?.getAttribute('href')).toBe(`${location.origin}/~/workspaces/${WORKSPACE_ID}`);
    expect(link?.getAttribute('target')).toBe('_blank');
  });
});

describe('marking notifications read', () => {
  beforeEach(openAsBrainPage);

  test('keeps focus in the list after Mark all as read', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    await openBell();
    const rows = await entryRows();
    await pressWithLateFrame(screen.getByRole('button', { name: 'Mark all as read' }), (button) =>
      userEvent.click(button),
    );
    expect(document.activeElement).toBe(rows[0]);
  });

  test('moves focus to the Inbox heading when the last unread entry is read with Unread on', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    const popover = screen.getByTestId('inbox-popover');
    await page
      .getByTestId('inbox-popover')
      .getByRole('switch', { name: 'Unread', exact: true })
      .click();
    await waitFor(async () => expect(await entryRows()).toHaveLength(1));
    await pressWithLateFrame(markReadButtons()[0], clickMarkRead);
    expect(document.activeElement).toBe(within(popover).getByRole('heading', { name: 'Inbox' }));
  });

  test('moves focus to the Inbox heading after Mark all as read with Unread on', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    await openBell();
    const popover = screen.getByTestId('inbox-popover');
    await page
      .getByTestId('inbox-popover')
      .getByRole('switch', { name: 'Unread', exact: true })
      .click();
    await waitFor(async () => expect(await entryRows()).toHaveLength(2));
    await pressWithLateFrame(screen.getByRole('button', { name: 'Mark all as read' }), (button) =>
      userEvent.click(button),
    );
    expect(document.activeElement).toBe(within(popover).getByRole('heading', { name: 'Inbox' }));
  });

  test('opening a thread the cached list does not cover leaves the badge to the server', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    const marking = held();
    api.holdMarkRead = marking.hold;
    act(() => emitOpenThread(threadIdFor('thread-elsewhere')));
    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    expect(bellLabel()).toBe('Inbox (1 unread)');
    api.holdMarkRead = null;
    marking.release();
    await settleRequests();
    expect(bellLabel()).toBe('Inbox (1 unread)');
  });

  test('marks an opened thread read before the count arrives, once however often it opens', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    const counts = held();
    api.holdCount = counts.hold;
    const marking = held();
    api.holdMarkRead = marking.hold;
    renderBell();
    act(() => emitOpenThread(threadIdFor('thread-a')));
    act(() => emitOpenThread(null));
    act(() => emitOpenThread(threadIdFor('thread-a')));
    await act(async () => {
      await Promise.resolve();
    });
    api.holdCount = null;
    counts.release();
    api.holdMarkRead = null;
    marking.release();
    await waitFor(() => expect(api.markReadBodies).not.toHaveLength(0));
    await settleRequests();
    expect(api.markReadBodies).toEqual([THREAD_A]);
  });

  async function prepareLinkedMentionRead(unread: 0 | 1, clipped = false) {
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
      eventName: 'comment_mention',
      unreadCount: unread,
    });
    const { promise: commentList, resolve: releaseList } = Promise.withResolvers<Response>();
    const network = fetch;
    let listRequested = false;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname.endsWith(`/v1/brains/${BRAIN_ID}/comments`)) {
        listRequested = true;
        return commentList;
      }
      return network(input, init);
    });
    onTestFinished(() => releaseList(Response.json({ items: [], nextCursor: null })));
    const comments = (hidden: boolean) => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <HostedBell />
          <div
            inert={hidden}
            data-testid="comments-viewport"
            style={clipped ? { height: 120, overflow: 'auto' } : undefined}
          >
            {clipped && <div aria-hidden="true" style={{ height: 240 }} />}
            <V1CommentsPanel
              docId="doc_01m7p56r9wf3jtg6dpvx1et083"
              editor={null}
              principalId="account-sam"
            />
          </div>
        </TooltipProvider>
      </QueryClientProvider>
    );
    const { rerender } = renderWithI18n(comments(false));
    await screen.findByRole('button', {
      name: unread === 0 ? 'Inbox' : 'Inbox (1 unread)',
    });
    await waitFor(() =>
      expect(
        queryClient.getQueryState(notificationKeys('account-sam').unreadCount(WORKSPACE_ID))
          ?.status,
      ).toBe('success'),
    );
    await waitFor(() => expect(listRequested).toBe(true));

    const openLink = () =>
      act(() => {
        requestThreadCardFocus(threadIdFor('thread-a'));
        emitOpenThread(threadIdFor('thread-a'));
      });
    openLink();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.queryByTestId(`comment-thread-${threadIdFor('thread-a')}`)).toBeNull();
    const readsBeforeCard = [...api.markReadBodies];
    const publishList = () =>
      releaseList(
        Response.json({
          items: [
            {
              brainId: BRAIN_ID,
              id: threadIdFor('thread-a'),
              documentId: 'doc_01m7p56r9wf3jtg6dpvx1et083',
              path: 'release-notes.md',
              target: { kind: 'text', quote: 'Original selected text' },
              passage: { kind: 'lost', reason: null },
              visibility: 'shared',
              createdBy: { userId: ALEX_ID, name: '', image: null, email: '' },
              actor: null,
              status: 'open',
              createdAt: '1970-01-01T00:00:01.000Z',
              updatedAt: null,
              messages: [
                {
                  brainId: BRAIN_ID,
                  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et083',
                  id: 'first-message',
                  threadId: threadIdFor('thread-a'),
                  createdBy: { userId: ALEX_ID, name: '', image: null, email: '' },
                  actor: null,
                  resolvedDocuments: [],
                  resolvedMentions: [],
                  body: 'Please review the release date',
                  createdAt: '1970-01-01T00:00:01.000Z',
                  updatedAt: null,
                },
              ],
            },
          ],
          nextCursor: null,
        }),
      );
    return {
      openLink,
      publishList,
      readsBeforeCard,
      setHidden: (hidden: boolean) => rerender(comments(hidden)),
    };
  }

  async function checkLinkedMentionRead(unread: 0 | 1) {
    const { publishList, readsBeforeCard } = await prepareLinkedMentionRead(unread);
    publishList();
    const card = await screen.findByTestId(`comment-thread-${threadIdFor('thread-a')}`);
    expect(within(card).getByText('Please review the release date')).toBeVisible();
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    expect(readsBeforeCard).toEqual([]);
  }

  test('reads a linked mention once the conversation with a lost passage is shown', async () => {
    await checkLinkedMentionRead(1);
  });

  test('reads a linked mention after display with a zero cached unread count', async () => {
    await checkLinkedMentionRead(0);
  });

  test('keeps a linked mention unread while its comment card is in a hidden panel', async () => {
    const { publishList, setHidden } = await prepareLinkedMentionRead(1);
    setHidden(true);
    await act(async () => publishList());
    const card = await screen.findByTestId(`comment-thread-${threadIdFor('thread-a')}`);
    expect(card.closest('[inert]')).not.toBeNull();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    const readsWhileHidden = [...api.markReadBodies];
    setHidden(false);
    expect(within(card).getByText('Please review the release date')).toBeVisible();
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    expect(readsWhileHidden).toEqual([]);
  });

  test('reads a displayed linked mention after the focus request expires', async () => {
    const { publishList, readsBeforeCard } = await prepareLinkedMentionRead(1);
    expect(getThreadCardFocusRequest()).toBe(threadIdFor('thread-a'));
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 3 * COMMENT_REVEAL_WAIT_MS + 1);
    onTestFinished(() => clock.mockRestore());
    expect(getThreadCardFocusRequest()).toBeNull();
    publishList();
    const card = await screen.findByTestId(`comment-thread-${threadIdFor('thread-a')}`);
    expect(within(card).getByText('Please review the release date')).toBeVisible();
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    expect(readsBeforeCard).toEqual([]);
  });

  test('keeps an expired linked mention unread until its clipped card enters view', async () => {
    const { publishList } = await prepareLinkedMentionRead(1, true);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 3 * COMMENT_REVEAL_WAIT_MS + 1);
    onTestFinished(() => clock.mockRestore());
    expect(getThreadCardFocusRequest()).toBeNull();
    await act(async () => publishList());
    const card = await screen.findByTestId(`comment-thread-${threadIdFor('thread-a')}`);
    const viewport = screen.getByTestId('comments-viewport');
    expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      viewport.getBoundingClientRect().bottom,
    );
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    const readsWhileClipped = [...api.markReadBodies];
    card.scrollIntoView({ block: 'center', behavior: 'instant' });
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    expect(card).not.toHaveFocus();
    expect(readsWhileClipped).toEqual([]);
  });

  test('reads an ordinary thread open after the pending linked selection is closed', async () => {
    await prepareLinkedMentionRead(1);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 3 * COMMENT_REVEAL_WAIT_MS + 1);
    onTestFinished(() => clock.mockRestore());
    expect(getThreadCardFocusRequest()).toBeNull();
    act(() => emitOpenThread(null));
    act(() => emitOpenThread(threadIdFor('thread-a')));
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
  });

  test('reads a later linked mention while an earlier read for its thread is in flight', async () => {
    const { openLink, publishList } = await prepareLinkedMentionRead(1);
    const firstMark = held();
    api.holdMarkRead = firstMark.hold;
    try {
      const firstAt = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(firstAt);
      onTestFinished(() => clock.mockRestore());
      publishList();
      const card = await screen.findByTestId(`comment-thread-${threadIdFor('thread-a')}`);
      expect(within(card).getByText('Please review the release date')).toBeVisible();
      await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));

      clock.mockReturnValue(firstAt + 1);
      api.items = [
        ...inboxRow({
          subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
          eventName: 'comment_mention',
          latestAt: firstAt + 1,
        }),
      ];
      api.holdMarkRead = null;
      act(() => emitOpenThread(null));
      openLink();
      await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A, THREAD_A]));
    } finally {
      firstMark.release();
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    }
    expect(api.items[0]?.readAt).not.toBeNull();
  });

  test('two reads in flight refresh the list once, after the last one settles', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    await openBell();
    await entryRows();
    const gates = [held(), held()];
    api.holdMarkRead = () => gates[api.markReadBodies.length - 1]?.hold() ?? Promise.resolve();
    const listSettled = async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      await waitFor(() =>
        expect(queryClient.isFetching({ queryKey: notificationKeys('account-sam').lists })).toBe(0),
      );
    };
    const reads = listenToReads();
    try {
      const before = api.listRequests.length;
      for (const button of markReadButtons()) await clickMarkRead(button);
      await waitFor(() => expect(api.markReadBodies).toHaveLength(2));
      await waitFor(() => expect(bellLabel()).toBe('Inbox'));

      gates[0]?.release();
      await waitFor(() => expect(reads.received).toHaveLength(1));
      await listSettled();
      expect(api.listRequests.length).toBe(before);

      gates[1]?.release();
      await waitFor(() => expect(reads.received).toHaveLength(2));
      await waitFor(() => expect(api.listRequests.length).toBe(before + 1));
      await listSettled();
      expect(api.listRequests.length).toBe(before + 1);
    } finally {
      reads.close();
    }
  });

  test('keeps a read that succeeded and undoes one that failed beside it, even when the refresh fails', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    await openBell();
    await entryRows();
    const [markA, markB] = markReadButtons();
    const marking = held();
    api.holdMarkRead = marking.hold;
    await clickMarkRead(markA);
    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    api.holdMarkRead = null;
    api.failMarkRead = true;
    await clickMarkRead(markB);
    await waitFor(() => expect(errorNotices().length).toBeGreaterThan(0));
    api.failMarkRead = false;
    api.failList = true;
    api.failCount = true;
    marking.release();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await settleRequests();
    expect(bellLabel()).toBe('Inbox (1 unread)');
    expect((await entrySummaries()).toSorted()).toEqual([
      'Alex replied in Roadmap, Notes',
      'Unread: Alex replied in Roadmap, Notes',
    ]);
  });

  test('a later read updates a fresh badge while an earlier request remains pending', async () => {
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: THREAD_A.threadId },
      latestAt: Date.now() - MINUTE,
    });
    const earlier = issued(api.items[0]);
    const first = heldResponse();
    const second = heldResponse();
    api.holdMarkRead = () => (api.markReadBodies.length === 1 ? first.hold() : second.hold());

    await openBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await entryRows();
    await clickMarkRead(markReadButtons()[0]);
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([
        { kind: 'notifications', notificationIds: [earlier.id] },
      ]),
    );
    await screen.findByRole('button', { name: 'Inbox', exact: true });

    const later = issued(
      inboxRow({
        subject: { kind: 'comment_thread', id: THREAD_B.threadId },
        title: 'Later update',
        latestAt: Date.now() - 1_000,
      })[0],
    );
    api.items.push(later);
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    const laterRow = await screen.findByLabelText(/^Unread: Alex replied in Later update/);
    await clickMarkRead(
      within(issued(laterRow.parentElement ?? undefined)).getByRole('button', {
        name: 'Mark as read',
      }),
    );
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([
        { kind: 'notifications', notificationIds: [earlier.id] },
        { kind: 'notifications', notificationIds: [later.id] },
      ]),
    );
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });

    second.release();
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    expect(api.items.find(({ id }) => id === later.id)?.readAt).toEqual(expect.any(String));
    api.failMarkRead = true;
    api.failCount = true;
    api.failList = true;
    first.release();
    await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
    expect(bellLabel()).toBe('Inbox (1 unread)');
    expect(await entrySummaries()).toEqual([
      'Alex replied in Later update, Notes',
      'Unread: Alex replied in Roadmap, Notes',
    ]);
  });

  test.each(['refusal', 'new mention'] as const)(
    'keeps the first hundred IDs read when a later batch encounters %s',
    async (outcome) => {
      api.items = inboxRow({
        subject: { kind: 'comment_thread', id: THREAD_A.threadId },
        count: 101,
        unreadCount: 101,
      });
      const ids = api.items.map(({ id }) => id);
      const firstBatch = heldResponse();
      const finalBatch = heldResponse();
      const startedAt = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      const reads = listenToReads();
      onTestFinished(() => {
        clock.mockRestore();
        reads.close();
      });
      api.holdMarkRead = () =>
        api.markReadBodies.length === 1 ? firstBatch.hold() : finalBatch.hold();

      await openBell();
      await screen.findByRole('button', { name: 'Inbox (101 unread)' });
      for (let pagesLoaded = 2; pagesLoaded <= 3; pagesLoaded += 1) {
        await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
        await waitFor(() =>
          expect(
            queryClient.getQueryData<InfiniteData<NotificationListAnswer>>(
              notificationKeys('account-sam').list({ workspaceId: WORKSPACE_ID, unread: false }),
            )?.pages,
          ).toHaveLength(pagesLoaded),
        );
      }
      await clickMarkRead(markReadButtons()[0]);
      await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
      firstBatch.release();
      await waitFor(() => expect(api.markReadBodies).toHaveLength(2));
      clock.mockReturnValue(startedAt + 1);
      if (outcome === 'new mention') {
        api.items[100] = notification({
          id: issued(ids[100]),
          subject: { kind: 'comment_thread', id: THREAD_A.threadId },
          eventName: 'comment_mention',
          at: startedAt + 1,
        });
      }
      expect(api.markReadBodies).toEqual([
        { kind: 'notifications', notificationIds: ids.slice(0, 100) },
        { kind: 'notifications', notificationIds: ids.slice(100) },
      ]);
      if (outcome === 'refusal') {
        api.items.pop();
        api.failList = true;
        api.failCount = true;
      }
      finalBatch.release();

      if (outcome === 'refusal')
        await waitFor(() => expect(errorNotices().length).toBeGreaterThan(0));
      else await screen.findByLabelText(/^Unread: Alex mentioned you/);
      await reads.reach(1);
      await screen.findByRole('button', { name: 'Inbox (1 unread)' });
      await settleRequests();
      expect(api.items.filter((item) => item.readAt !== null)).toHaveLength(100);
      expect(api.items.slice(100).map((item) => item.readAt)).toEqual(
        outcome === 'refusal' ? [] : [null],
      );
      expect(reads.received).toEqual([{ accountId: 'account-sam', tab: expect.any(String) }]);
      expect(bellLabel()).toBe('Inbox (1 unread)');
    },
  );

  test.each(['entry', 'workspace'] as const)(
    'keeps a partial %s read provisional until the inbox can refresh',
    async (selection) => {
      const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
      api.items = inboxRow({ subject, count: 2, unreadCount: 2 });
      const ids = api.items.map(({ id }) => id);
      const upgradedId = issued(ids[1]);
      const marking = heldResponse();
      api.holdMarkRead = marking.hold;
      const startedAt = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      onTestFinished(() => clock.mockRestore());

      await openBell();
      await screen.findByRole('button', { name: 'Inbox (2 unread)' });
      await entryRows();
      if (selection === 'entry') await clickMarkRead(markReadButtons()[0]);
      else await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
      const posted =
        selection === 'entry'
          ? { kind: 'notifications', notificationIds: ids }
          : { kind: 'workspace', workspaceId: WORKSPACE_ID };
      await waitFor(() => expect(api.markReadBodies).toEqual([posted]));
      await screen.findByRole('button', { name: 'Inbox', exact: true });

      clock.mockReturnValue(startedAt + 1);
      api.items[1] = notification({
        id: upgradedId,
        subject,
        eventName: 'comment_mention',
        at: startedAt + 1,
      });
      api.failList = true;
      api.failCount = true;
      marking.release();

      await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
      expect(api.items.map((item) => item.readAt === null)).toEqual([false, true]);
      expect(bellLabel()).toBe(selection === 'entry' ? 'Inbox (1 unread)' : 'Inbox (2 unread)');
      expect(await entrySummaries()).toEqual(['Unread: Alex replied in Roadmap, Notes']);
      expect(screen.queryByRole('button', { name: 'Mark as read', exact: true })).toBeNull();

      await act(() =>
        markNotificationsRead(
          queryClient,
          { accountId: 'account-sam', connect: connectNotifications },
          { notificationIds: [upgradedId] },
        ),
      );
      expect(api.markReadBodies).toEqual([posted]);

      api.failList = false;
      api.failCount = false;
      api.holdMarkRead = null;
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await screen.findByLabelText(/^Unread: Alex mentioned you in Roadmap, Notes/);
      const mark = await screen.findByRole('button', { name: 'Mark as read', exact: true });
      await clickMarkRead(mark);
      await waitFor(() =>
        expect(api.markReadBodies).toEqual([
          posted,
          { kind: 'notifications', notificationIds: [upgradedId] },
        ]),
      );
      await waitFor(() => expect(api.items.every((item) => item.readAt !== null)).toBe(true));
    },
  );

  test('a partial read replaces a pending Unread list while a separate read still waits', async () => {
    const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
    api.items = inboxRow({ subject, count: 2, unreadCount: 2 });
    const ids = api.items.map(({ id }) => id);
    const upgradedId = issued(ids[1]);
    const other = issued(
      inboxRow({
        subject: { kind: 'comment_thread', id: THREAD_B.threadId },
        title: 'Separate pending reply',
        latestAt: Date.now() - 12 * MINUTE,
      })[0],
    );
    api.items.push(other);
    const marking = heldResponse();
    const otherMarking = heldResponse();
    const stale = heldResponse();
    const replacement = heldResponse();
    const replies: Promise<Response>[] = [];
    const fetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const reply = fetch(input, init);
        if (
          url.pathname !== '/v1/me/notifications' ||
          url.searchParams.get('unread') !== 'true' ||
          url.searchParams.get('limit') === '0'
        )
          return reply;
        const gate = replies.length === 0 ? stale : replacement;
        replies.push(reply);
        return reply.then(async (response) => {
          await gate.hold();
          return response;
        });
      }),
    );
    api.holdMarkRead = () =>
      api.markReadBodies.length === 1 ? marking.hold() : otherMarking.hold();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    onTestFinished(() => clock.mockRestore());

    await openBell();
    await entryRows();
    await clickMarkRead(markReadButtons()[0]);
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds: ids }]),
    );
    await clickMarkRead(markReadButtons()[0]);
    const posted = [
      { kind: 'notifications', notificationIds: ids },
      { kind: 'notifications', notificationIds: [other.id] },
    ];
    await waitFor(() => expect(api.markReadBodies).toEqual(posted));
    await userEvent.click(screen.getByRole('switch', { name: 'Unread' }));
    await screen.findByText('Loading notifications');
    await waitFor(() => expect(replies).toHaveLength(1));
    await issued(replies[0]);

    clock.mockReturnValue(startedAt + 1);
    api.items[1] = notification({
      id: upgradedId,
      subject,
      eventName: 'comment_mention',
      at: startedAt + 1,
    });
    marking.release();
    await waitFor(() => expect(replies).toHaveLength(2));
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    await issued(replies[1]);
    await act(async () => stale.release());
    expect(screen.getByText('Loading notifications')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Mark as read', exact: true })).toBeNull();

    replacement.release();
    await screen.findByLabelText(/^Unread: Alex mentioned you in Roadmap, Notes/);
    expect(screen.queryByLabelText(/^Unread: Alex replied in Roadmap/)).toBeNull();
    expect(api.markReadBodies).toEqual(posted);
    otherMarking.release();
  });

  test('a partial thread read protects an inbox loaded after the write started', async () => {
    const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
    const replies = inboxRow({ subject, count: 2, unreadCount: 2 });
    const upgradedId = issued(replies[1]).id;
    const other = issued(
      inboxRow({
        subject: { kind: 'comment_thread', id: THREAD_B.threadId },
        title: 'Separate pending reply',
      })[0],
    );
    api.items = [...replies, other];
    const marking = heldResponse();
    const otherMarking = heldResponse();
    api.holdMarkRead = () =>
      api.markReadBodies.length === 1 ? marking.hold() : otherMarking.hold();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    onTestFinished(() => clock.mockRestore());

    renderBell();
    const bell = await screen.findByRole('button', { name: 'Inbox (3 unread)' });
    act(() => emitOpenThread(THREAD_A.threadId));
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    act(() => {
      void markNotificationsRead(
        queryClient,
        { accountId: 'account-sam', connect: connectNotifications },
        { notificationIds: [other.id] },
      );
    });
    const posted = [THREAD_A, { kind: 'notifications', notificationIds: [other.id] }];
    await waitFor(() => expect(api.markReadBodies).toEqual(posted));

    await userEvent.click(bell);
    const staleRow = await screen.findByLabelText(/^Unread: Alex replied in Roadmap, Notes/);
    const controls = within(issued(staleRow.parentElement ?? undefined));
    expect(controls.getByRole('button', { name: 'Mark as read' })).toBeTruthy();
    clock.mockReturnValue(startedAt + 1);
    api.items[1] = notification({
      id: upgradedId,
      subject,
      eventName: 'comment_mention',
      at: startedAt + 1,
    });
    marking.release();

    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    await waitFor(() =>
      expect(controls.queryByRole('button', { name: 'Mark as read' })).toBeNull(),
    );
    expect(staleRow).toBeVisible();

    otherMarking.release();
    await screen.findByLabelText(/^Unread: Alex mentioned you in Roadmap, Notes/);
    expect(api.markReadBodies).toEqual(posted);
  });

  test('puts the entry and the badge back when a read fails and the refresh fails too', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    await entryRows();
    api.failMarkRead = true;
    api.failList = true;
    api.failCount = true;
    await clickMarkRead(markReadButtons()[0]);
    await waitFor(() => expect(errorNotices().length).toBeGreaterThan(0));
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await settleRequests();
    expect(bellLabel()).toBe('Inbox (1 unread)');
    expect(await entrySummaries()).toEqual(['Unread: Alex replied in Roadmap, Notes']);
  });

  test('a mark-read answered 503 under a code this build does not know may have applied, so the row is not offered again', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: THREAD_A.threadId } });
    await openBell();
    await entryRows();
    api.failMarkRead = true;
    api.markReadFailureCode = 'A_CODE_THIS_BUILD_DOES_NOT_KNOW';
    api.failList = true;
    await clickMarkRead(markReadButtons()[0]);
    await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
    await settleRequests();
    expect(
      within(screen.getByTestId('inbox-popover')).queryByRole('button', { name: 'Mark as read' }),
    ).toBeNull();
  });

  test('a lost mark-read reply requires a fresh notification before the row can be marked again', async () => {
    const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
    api.items = inboxRow({ subject });
    const { id } = issued(api.items[0]);
    await openBell();
    await entryRows();
    api.loseMarkReadResponse = true;
    api.failList = true;
    await clickMarkRead(markReadButtons()[0]);
    await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
    expect(issued(api.items[0]).readAt).not.toBeNull();
    api.items[0] = notification({ id, subject, eventName: 'comment_mention', at: Date.now() });
    expect(await entrySummaries()).toEqual(['Unread: Alex replied in Roadmap, Notes']);
    expect(
      within(screen.getByTestId('inbox-popover')).queryByRole('button', { name: 'Mark as read' }),
    ).toBeNull();
    await act(() =>
      markNotificationsRead(
        queryClient,
        { accountId: 'account-sam', connect: connectNotifications },
        { notificationIds: [id] },
      ),
    );
    expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds: [id] }]);
    expect(issued(api.items[0]).readAt).toBeNull();

    api.failList = false;
    api.loseMarkReadResponse = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByLabelText(/^Unread: Alex mentioned you/);
    await clickMarkRead(markReadButtons()[0]);
    await waitFor(() => expect(issued(api.items[0]).readAt).not.toBeNull());
  });

  test('Mark all as read keeps the workspace badge clear while the successful write refreshes', async () => {
    useWorkspaceCounts();
    api.items = [
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
        brainId: SPECS,
      }),
    ];
    await openBell();
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await waitFor(async () => expect(await entrySummaries()).toHaveLength(2));
    const refresh = heldResponse();
    const listed = api.listRequests.length;
    api.holdList = refresh.hold;
    api.holdCount = refresh.hold;
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    await waitFor(() => expect(api.listRequests.length).toBeGreaterThan(listed));
    expect(api.markReadBodies).toEqual([{ kind: 'workspace', workspaceId: WORKSPACE_ID }]);
    expect(api.items.every((item) => item.readAt !== null)).toBe(true);
    expect(bellLabel()).toBe('Inbox');
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).toBeNull();
    refresh.release();
    await settleRequests();
    expect(bellLabel()).toBe('Inbox');
  });

  test('Mark all as read puts everything back and says so when it fails', async () => {
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    await openBell();
    await entryRows();
    api.failMarkRead = true;
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    await waitFor(() => expect(errorNotices().length).toBeGreaterThan(0));
    await screen.findByLabelText(/^Unread: Alex replied in Roadmap, Notes/);
    expect(await entrySummaries()).toEqual(['Unread: Alex replied in Roadmap, Notes']);
    expect(await screen.findByRole('button', { name: 'Mark all as read' })).toBeTruthy();
  });

  test('Mark as read on one entry marks only that entry', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    const notificationIds = api.items.slice(1).map(({ id }) => id);
    await openBell();
    await entryRows();
    await clickMarkRead(markReadButtons()[1]);
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    expect(screen.getByTestId('inbox-popover')).toBeTruthy();
  });

  test('keeps focus on the entry after Mark as read, and on the next entry when read entries are hidden', async () => {
    api.items = ['a', 'b', 'c'].flatMap((id, index) =>
      inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
        latestAt: Date.now() - (index + 1) * MINUTE,
      }),
    );
    await openBell();
    const rows = await entryRows();
    await pressWithLateFrame(markReadButtons()[0], clickMarkRead);
    expect(document.activeElement).toBe(rows[0]);

    await page
      .getByTestId('inbox-popover')
      .getByRole('switch', { name: 'Unread', exact: true })
      .click();
    await waitFor(async () => expect(await entryRows()).toHaveLength(2));
    const [first, second] = await entryRows();
    await pressWithLateFrame(markReadButtons()[0], clickMarkRead);
    expect(document.activeElement).toBe(second);
    expect(first?.isConnected).toBe(false);
  });

  test('with Unread on, Mark as read clears only the selected row and focuses the next row for that thread', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        eventName: 'comment_reply',
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        eventName: 'comment_mention',
        latestAt: Date.now() - 2 * MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-b') },
        latestAt: Date.now() - 3 * MINUTE,
      }),
    ];
    await openBell();
    await page
      .getByTestId('inbox-popover')
      .getByRole('switch', { name: 'Unread', exact: true })
      .click();
    await waitFor(async () => expect(await entryRows()).toHaveLength(3));
    const [selected, sameThread] = await entryRows();
    await pressWithLateFrame(markReadButtons()[0], clickMarkRead);
    expect(selected?.isConnected).toBe(false);
    expect(sameThread?.isConnected).toBe(true);
    expect(document.activeElement).toBe(sameThread);
  });

  test('a read in the inbox lowers the badge at once and tells the other tabs of this account', async () => {
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-b') } }),
    ];
    const heard: unknown[] = [];
    const otherTab = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
    otherTab.onmessage = (event: MessageEvent<unknown>) => heard.push(event.data);
    const markRead = held();
    try {
      await openBell();
      await entryRows();
      api.holdMarkRead = markRead.hold;
      await clickMarkRead(markReadButtons()[0]);
      await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
      expect(heard).toEqual([]);
      markRead.release();
      await waitFor(() =>
        expect(heard).toEqual([{ accountId: 'account-sam', tab: expect.any(String) }]),
      );
    } finally {
      otherTab.close();
    }
  });

  test('hides Mark all as read while nothing is unread', async () => {
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
      unreadCount: 0,
    });
    await openBell();
    await entryRows();
    expect(screen.queryByRole('button', { name: /Mark all/ })).toBeNull();
  });

  test('opening a thread from anywhere sends nothing while nothing is unread, then marks its notifications read and lowers the badge', async () => {
    renderBell();
    await waitFor(() => expect(api.countRequests.length).toBe(1));
    await settleRequests();
    act(() => emitOpenThread(threadIdFor('thread-a')));
    await settleRequests();
    expect(api.markReadBodies).toEqual([]);
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('thread-b') },
      actors: [PRIYA],
    });
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    act(() => emitOpenThread(threadIdFor('thread-b')));
    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
    await settleRequests();
    expect(api.markReadBodies).toEqual([THREAD_B]);
  });
  test('opening a thread with unread notifications marks it read while the workspace is still unknown', async () => {
    useWorkspaceCounts();
    api.failBrainReads = 10;
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('thread-a') } });
    renderBell();
    await waitFor(() => expect(brainReadIndexes().length).toBeGreaterThan(0));
    await settleRequests();
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    expect(api.countRequests).toEqual([]);
    act(() => emitOpenThread(threadIdFor('thread-a')));
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
  });

  test('a refused thread read restores the selected brain and leaves the matching thread in another brain unread', async () => {
    useWorkspaceCounts();
    const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
    api.items = [...inboxRow({ subject }), ...inboxRow({ subject, brainId: SPECS })];
    const marking = heldResponse();
    api.holdMarkRead = marking.hold;
    const reads = listenToReads();
    onTestFinished(reads.close);
    const barrier = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
    onTestFinished(() => barrier.close());

    await openBell();
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    expect((await entrySummaries()).toSorted()).toEqual([
      'Unread: Alex replied in Roadmap, Notes',
      'Unread: Alex replied in Roadmap, Specs',
    ]);
    act(() => emitOpenThread(THREAD_A.threadId));
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    expect((await entrySummaries()).toSorted()).toEqual([
      'Alex replied in Roadmap, Notes',
      'Unread: Alex replied in Roadmap, Specs',
    ]);

    api.items = api.items.filter((item) => item.brainId === SPECS);
    api.failList = true;
    api.failCount = true;
    marking.release();

    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
    expect((await entrySummaries()).toSorted()).toEqual([
      'Unread: Alex replied in Roadmap, Notes',
      'Unread: Alex replied in Roadmap, Specs',
    ]);
    barrier.postMessage('settled');
    await reads.reach(1);
    expect(reads.received).toEqual(['settled']);
    expect(errorNotices()).toHaveLength(0);
    expect(api.items[0]?.readAt).toBeNull();
  });

  test('a refused thread read preserves a live refresh and another page loaded while it waited', async () => {
    useWorkspaceCounts();
    const subject = { kind: 'comment_thread', id: THREAD_A.threadId } as const;
    api.items = [...inboxRow({ subject }), ...inboxRow({ subject, brainId: SPECS })];
    const marking = heldResponse();
    api.holdMarkRead = marking.hold;

    await openBell();
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await entryRows();
    act(() => emitOpenThread(THREAD_A.threadId));
    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });

    api.items = [
      ...api.items.filter((item) => item.brainId === SPECS),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('later-mention') },
        eventName: 'comment_mention',
        title: 'New brief',
        brainId: SPECS,
        count: 2,
        unreadCount: 2,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('older-replies') },
        title: 'Older replies',
        count: 50,
        unreadCount: 0,
        latestAt: Date.now() - 8 * MINUTE,
        brainId: SPECS,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('last-page') },
        title: 'Old handoff',
        unreadCount: 0,
        latestAt: Date.now() - 70 * MINUTE,
        brainId: SPECS,
      }),
    ];
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (3 unread)' });
    await screen.findByLabelText(/mentioned you in New brief/);
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByLabelText(/replied in Old handoff/);

    api.failCount = true;
    api.failList = true;
    marking.release();

    await screen.findByText("Couldn't refresh notifications.", {}, { timeout: 5_000 });
    expect(bellLabel()).toBe('Inbox (3 unread)');
    expect(screen.queryByLabelText(/replied in Roadmap, Notes/)).toBeNull();
    expect(screen.getByLabelText(/mentioned you in New brief/)).toBeVisible();
    expect(screen.getByLabelText(/replied in Old handoff/)).toBeVisible();
    expect(screen.getByLabelText(/^Unread: Alex replied in Roadmap, Specs/)).toBeVisible();
    expect(errorNotices()).toHaveLength(0);
  });

  test('opening a thread with nothing unread sends one mark-read while another brain in the workspace has unread notifications, which keep the badge', async () => {
    useWorkspaceCounts();
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-a') },
        unreadCount: 0,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('thread-s') },
        brainId: SPECS,
      }),
    ];
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });

    act(() => emitOpenThread(threadIdFor('thread-a')));

    await waitFor(() => expect(api.markReadBodies).toEqual([THREAD_A]));
    await settleRequests();
    expect(bellLabel()).toBe('Inbox (1 unread)');
  });
});

describe('keeping the bell current', () => {
  beforeEach(openAsBrainPage);

  test('a notifications signal refetches the count, and other signals do not', async () => {
    api.items = unreadNotifications(1);
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    api.items = unreadNotifications(2);
    act(() => emitDocumentsChanged(['comments', 'files']));
    await settleRequests();
    expect(api.countRequests.length).toBe(1);
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await settleRequests();
    expect(api.countRequests.length).toBe(2);
  });

  test('stops listening once no bell is showing', async () => {
    api.items = unreadNotifications(1);
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    cleanup();
    act(() => emitDocumentsChanged(['notifications']));
    await settleRequests();
    expect(api.countRequests.length).toBe(1);

    renderBell();
    api.items = unreadNotifications(5);
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (5 unread)' });
    await settleRequests();
    expect(api.countRequests.length).toBe(2);
  });

  test('returning to the window refetches a count that has gone stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    api.items = unreadNotifications(1);
    renderBell();
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    api.items = unreadNotifications(4);
    act(() => returnToWindow());
    await settleRequests();
    expect(api.countRequests.length).toBe(1);

    vi.setSystemTime(Date.now() + MINUTE);
    act(() => returnToWindow());
    await screen.findByRole('button', { name: 'Inbox (4 unread)' });
    await settleRequests();
    expect(api.countRequests.length).toBe(2);
  });
});
