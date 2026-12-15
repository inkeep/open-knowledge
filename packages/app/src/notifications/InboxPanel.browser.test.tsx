import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent as browserUserEvent, page } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import { queryClient } from '@/lib/data/query-client';
import { hashFromThreadId } from '@/lib/doc-hash';
import { parkPointerInCorner } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { InboxPanel, type InboxTargetOf } from './InboxPanel';
import { InboxPopover } from './InboxPopover';
import { setInboxUnreadOnly } from './inbox-unread-preference';
import { type InboxScope, unreadCountOptions } from './notification-queries';
import {
  agentCredit,
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  personCredit,
  threadIdFor,
} from './notifications-api.test-helper';
import { connectNotifications } from './notifications-client';

const ACME = 'wsp_01jcx3r7m8e9fq2v5w6yz0acme';
const ROADMAP = '11111111-1111-4111-8111-111111111111';
const HANDBOOK = '22222222-2222-4222-8222-222222222222';
const MINUTE = 60_000;
const MIDDAY = new Date(2026, 5, 15, 12, 0, 0);

const LONG_TITLE =
  'Quarterly planning notes for the platform, design and research teams, including every open question raised during the review';

const BRAINS = [
  {
    brainId: ROADMAP,
    name: 'Roadmap',
    path: '/acme/roadmap/',
  },
  {
    brainId: HANDBOOK,
    name: 'Handbook',
    path: '/acme/handbook/',
  },
];

const linkTarget: InboxTargetOf = (entry) => {
  const brain = BRAINS.find((candidate) => candidate.brainId === entry.brainId);
  if (brain === undefined) return { kind: 'inert' };
  const href =
    entry.subject?.kind === 'comment_thread'
      ? `${brain.path}${hashFromThreadId(entry.subject.id)}`
      : brain.path;
  return { kind: 'link', href, place: brain.name };
};

let api: NotificationsApiFake;

function CountedInboxPanel(props: Omit<ComponentProps<typeof InboxPanel>, 'unread'>) {
  const unread = useQuery(unreadCountOptions(props.source, props.scope.workspaceId)).data ?? null;
  return <InboxPanel {...props} unread={unread} />;
}

function renderInbox(scope: InboxScope = { workspaceId: ACME }) {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <div className="flex justify-end p-2">
        <InboxPopover
          open
          onOpenChange={() => {}}
          label="Inbox for Acme"
          trigger={<Button variant="ghost">Inbox</Button>}
        >
          <CountedInboxPanel
            source={{ accountId: 'account-sam', connect: connectNotifications }}
            scope={scope}
            targetOf={linkTarget}
          />
        </InboxPopover>
      </div>
    </QueryClientProvider>,
  );
}

async function entries(): Promise<HTMLElement[]> {
  return within(await screen.findByTestId('inbox-popover')).findAllByRole('link');
}

function expectNoSidewaysScroll(): void {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MIDDAY);
  api = installNotificationsApi();
  api.items = [
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-long') },
      workspaceId: ACME,
      brainId: ROADMAP,
      title: LONG_TITLE,
      eventName: 'comment_mention',
      count: 3,
      actors: [
        personCredit({ userId: 'user_alexandra_0000000000000000', name: 'Alexandra Montgomery' }),
        agentCredit({ userId: 'user_priya_00000000000000000000', name: 'Priyanka Venkataraman' }),
        personCredit({ userId: 'user_dana_000000000000000000000', name: 'Dana Whitfield' }),
      ],
      latestAt: Date.now() - 2 * MINUTE,
    }),
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
      workspaceId: ACME,
      brainId: HANDBOOK,
      title: 'Onboarding',
      latestAt: Date.now() - 5 * MINUTE,
    }),
    ...inboxRow({
      subject: { kind: 'workspace', id: ACME },
      workspaceId: ACME,
      brainId: null,
      title: 'Acme',
      eventName: 'membership_added',
      unreadCount: 0,
      latestAt: Date.now() - 3 * 24 * 60 * MINUTE,
    }),
  ];
});

afterEach(async () => {
  cleanup();
  setInboxUnreadOnly(false);
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  await page.viewport(1280, 800);
});

describe('the inbox popover in a real browser', () => {
  test('reads top to bottom from the keyboard, with visible focus and Mark as read shown on focus', async () => {
    await page.viewport(1280, 800);
    await parkPointerInCorner(browserUserEvent);
    renderInbox();
    const [longEntry] = await entries();
    if (longEntry === undefined) throw new Error('the list has no entries');
    const popover = screen.getByTestId('inbox-popover');
    const firstMark = within(popover).getAllByRole('button', { name: 'Mark as read' })[0];
    if (firstMark === undefined) throw new Error('the unread entry offers no Mark as read');
    expect(getComputedStyle(firstMark).opacity).toBe('0');

    within(popover).getByRole('switch', { name: 'Unread' }).focus();
    const order: string[] = [];
    for (let step = 0; step < 2; step += 1) {
      await userEvent.tab();
      const active = document.activeElement as HTMLElement | null;
      order.push(active?.getAttribute('aria-label') ?? active?.textContent?.trim() ?? '');
    }
    expect(order[1]).toBe('Mark as read');
    expect(document.activeElement).toBe(firstMark);
    await waitFor(() => expect(getComputedStyle(firstMark).opacity).toBe('1'));
    longEntry.focus();
    expect(getComputedStyle(longEntry).boxShadow).not.toBe('none');

    expect(within(popover).getByRole('heading', { name: 'Today' })).toBeTruthy();
    expect(within(popover).getByRole('heading', { name: 'Earlier' })).toBeTruthy();
    expectNoSidewaysScroll();
    await page.screenshot({ path: '../../test-results/r02/inbox-desktop.png' });
  });

  test('shows Mark as read when a row is hovered', async () => {
    await page.viewport(1280, 800);
    await parkPointerInCorner(browserUserEvent);
    renderInbox();
    const [, handbook] = await entries();
    if (handbook === undefined) throw new Error('the list is short');
    const mark = within(handbook.parentElement as HTMLElement).getByRole('button', {
      name: 'Mark as read',
    });
    expect(getComputedStyle(mark).opacity).toBe('0');
    const box = mark.getBoundingClientRect();
    expect(
      document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('a'),
    ).toBe(handbook);
    await page.elementLocator(handbook).hover();
    await waitFor(() => expect(getComputedStyle(mark).opacity).toBe('1'));
    await page.screenshot({ path: '../../test-results/r02/inbox-hover.png' });
  });

  test('fits a phone-width screen without sideways scrolling, with long entries kept to two lines', async () => {
    await page.viewport(375, 740);
    renderInbox();
    await entries();
    const popover = screen.getByTestId('inbox-popover');
    const summary = (await within(popover).findByText(/Quarterly planning notes/)).parentElement;
    if (summary === null) throw new Error('the summary is missing');
    const lineHeight = Number.parseFloat(getComputedStyle(summary).lineHeight);
    expect(summary.scrollHeight).toBeGreaterThan(lineHeight * 2);
    expect(summary.getBoundingClientRect().height).toBeLessThanOrEqual(lineHeight * 2 + 1);
    const box = popover.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    const unread = within(popover).getByText('Unread');
    expect(unread.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
    expectNoSidewaysScroll();
    await page.screenshot({ path: '../../test-results/r02/inbox-phone.png' });
  });

  test('lists every brain in the workspace with no brain filter to change it', async () => {
    renderInbox();
    expect((await entries()).map((link) => link.getAttribute('href'))).toEqual([
      `/acme/roadmap/#/?thread=${threadIdFor('t-long')}`,
      `/acme/handbook/#/?thread=${threadIdFor('t-handbook')}`,
    ]);
    expect(screen.queryByRole('combobox', { name: 'Filter by brain' })).toBeNull();
    expect(screen.queryByText('All brains')).toBeNull();
    expect(api.listRequests.every((request) => request.workspaceId === ACME)).toBe(true);
  });
});

describe('the Unread switch is remembered', () => {
  function unreadSwitch(): HTMLElement {
    return within(screen.getByTestId('inbox-popover')).getByRole('switch', { name: 'Unread' });
  }

  async function shownHrefs(): Promise<(string | null)[]> {
    return (await entries()).map((link) => link.getAttribute('href'));
  }

  beforeEach(() => {
    api.items = api.items.map((item) =>
      item.eventName === 'comment_reply' &&
      item.subject.kind === 'comment_thread' &&
      item.subject.threadId === threadIdFor('t-handbook')
        ? { ...item, readAt: item.updatedAt }
        : item,
    );
  });

  test('reopening the inbox keeps Unread on until it is turned off', async () => {
    const first = renderInbox();
    expect(await shownHrefs()).toHaveLength(2);
    await userEvent.click(unreadSwitch());
    await waitFor(async () =>
      expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
    );
    first.unmount();

    const second = renderInbox();
    await waitFor(async () =>
      expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
    );
    expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
    await userEvent.click(unreadSwitch());
    await waitFor(async () => expect(await shownHrefs()).toHaveLength(2));
    second.unmount();

    renderInbox();
    await waitFor(async () => expect(await shownHrefs()).toHaveLength(2));
    expect(unreadSwitch().getAttribute('aria-checked')).toBe('false');
  });

  test('still filters for the open inbox when the browser refuses to save it', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    renderInbox();
    expect(await shownHrefs()).toHaveLength(2);
    await userEvent.click(unreadSwitch());
    await waitFor(async () =>
      expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
    );
    expect(localStorage.getItem('ok-inbox-unread-only-v1')).toBeNull();
  });

  test('reopens on a choice another tab saved while this inbox was closed', async () => {
    const first = renderInbox();
    expect(await shownHrefs()).toHaveLength(2);
    expect(unreadSwitch().getAttribute('aria-checked')).toBe('false');
    first.unmount();
    localStorage.setItem('ok-inbox-unread-only-v1', 'true');
    window.dispatchEvent(new StorageEvent('storage', { key: 'ok-inbox-unread-only-v1' }));

    renderInbox();
    await waitFor(async () =>
      expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
    );
    expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
  });

  test('follows a change made in another tab', async () => {
    renderInbox();
    expect(await shownHrefs()).toHaveLength(2);
    localStorage.setItem('ok-inbox-unread-only-v1', 'true');
    window.dispatchEvent(new StorageEvent('storage', { key: 'ok-inbox-unread-only-v1' }));
    await waitFor(async () =>
      expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
    );
    expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
  });
});

describe('rows grouped in the app from single notifications', () => {
  const person = (name: string) =>
    personCredit({ userId: `user_${name.toLowerCase().padEnd(27, '0')}`, name });
  const thread = { kind: 'comment_thread' as const, id: threadIdFor('t-launch') };

  async function rowNames(): Promise<(string | null)[]> {
    return (await entries()).map((link) => link.getAttribute('aria-label'));
  }

  test('shows a thread with one mention and three replies as a replies row and a mentions row', async () => {
    api.items = [
      ...inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        eventName: 'comment_reply',
        count: 3,
        unreadCount: 3,
        actors: [person('Sam'), person('Dana'), person('Priya')],
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        eventName: 'comment_mention',
        actors: [person('Alex')],
        latestAt: Date.now() - 10 * MINUTE,
      }),
    ];
    renderInbox();

    expect(await rowNames()).toEqual([
      'Unread: Sam, Dana, and Priya replied in Launch plan, Roadmap, 3 updates · 1 minute ago',
      'Unread: Alex mentioned you in Launch plan, Roadmap, 10 minutes ago',
    ]);
    expect(api.listRequests[0]).toEqual(
      expect.objectContaining({ workspaceId: ACME, unread: false, limit: 50, cursor: null }),
    );
  });

  test('with Unread on, a row counts and names only its unread notifications', async () => {
    api.items = inboxRow({
      subject: thread,
      workspaceId: ACME,
      brainId: ROADMAP,
      title: 'Launch plan',
      count: 3,
      unreadCount: 1,
      actors: [person('Sam'), person('Dana'), person('Priya')],
      latestAt: Date.now() - MINUTE,
    });
    renderInbox();
    expect(await rowNames()).toEqual([
      'Unread: Sam, Dana, and Priya replied in Launch plan, Roadmap, 3 updates · 1 minute ago',
    ]);

    await userEvent.click(
      within(screen.getByTestId('inbox-popover')).getByRole('switch', { name: 'Unread' }),
    );

    await waitFor(async () =>
      expect(await rowNames()).toEqual([
        'Unread: Sam replied in Launch plan, Roadmap, 1 minute ago',
      ]),
    );
  });

  test('with Unread on, reading every row of a first page that has older unread pages offers Load more and never says you are caught up', async () => {
    setInboxUnreadOnly(true);
    api.items = [
      ...inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        count: 50,
        unreadCount: 50,
        latestAt: Date.now() - MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-older') },
        workspaceId: ACME,
        brainId: HANDBOOK,
        title: 'Onboarding',
        latestAt: Date.now() - 120 * MINUTE,
      }),
    ];
    const markRead = Promise.withResolvers<void>();
    api.holdMarkRead = () => markRead.promise;
    onTestFinished(() => markRead.resolve());
    renderInbox();
    const popover = await screen.findByTestId('inbox-popover');
    const [launch] = await entries();
    if (launch === undefined) throw new Error('the inbox lists no entries');
    expect(within(popover).getByRole('button', { name: 'Load more' })).toBeTruthy();

    await page.elementLocator(launch).hover();
    await browserUserEvent.click(
      within(launch.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );

    await waitFor(() => expect(within(popover).queryAllByRole('link')).toHaveLength(0));
    expect(within(popover).getByRole('button', { name: 'Load more' })).toBeTruthy();
    expect(within(popover).queryByText("You're all caught up!")).toBeNull();
    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
  });
});
