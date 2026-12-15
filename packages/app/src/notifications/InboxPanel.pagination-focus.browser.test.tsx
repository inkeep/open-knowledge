import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { InboxPanel } from './InboxPanel';
import { InboxPopover } from './InboxPopover';
import { unreadCountOptions } from './notification-queries';
import {
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  threadIdFor,
  WORKSPACE_ID,
} from './notifications-api.test-helper';
import { connectNotifications } from './notifications-client';

let api: NotificationsApiFake;
let client: QueryClient;

const PAGE = 50;

function notes(count: number) {
  const newest = Date.now();
  return Array.from({ length: count }, (_, index) =>
    inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor(`thread-${index}`) },
      title: `Note ${index}`,
      latestAt: newest - index * 60_000,
    }),
  ).flat();
}

function CountedInboxPanel(props: Omit<ComponentProps<typeof InboxPanel>, 'unread'>) {
  const unread = useQuery(unreadCountOptions(props.source, props.scope.workspaceId)).data ?? null;
  return <InboxPanel {...props} unread={unread} />;
}

function renderInbox(surface: 'page' | 'popover') {
  const panel = (
    <CountedInboxPanel
      source={{ accountId: 'pagination-reader', connect: connectNotifications }}
      scope={{ workspaceId: WORKSPACE_ID }}
      targetOf={(notification) => ({ kind: 'link', href: `#${notification.subject?.id}` })}
    />
  );
  renderWithI18n(
    <QueryClientProvider client={client}>
      {surface === 'page' ? (
        panel
      ) : (
        <InboxPopover open onOpenChange={() => {}} label="Inbox" trigger={<Button>Inbox</Button>}>
          {panel}
        </InboxPopover>
      )}
    </QueryClientProvider>,
  );
}

async function startPageLoad() {
  const load = await screen.findByRole('button', { name: 'Load more' });
  const hold = Promise.withResolvers<void>();
  api.holdList = () => hold.promise;
  onTestFinished(() => hold.resolve());
  load.focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(api.listRequests).toHaveLength(2));
  return { load, release: hold.resolve };
}

function spokenStatus(): string {
  return screen
    .getAllByRole('status')
    .map((region) => region.textContent)
    .join(' ');
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  api = installNotificationsApi();
  api.items = notes(PAGE + 1);
});

afterEach(async () => {
  cleanup();
  await client.cancelQueries();
  client.clear();
  vi.unstubAllGlobals();
});

describe('inbox pagination keyboard focus', () => {
  for (const surface of ['page', 'popover'] as const) {
    test(`the ${surface} keeps focus while loading, ignores duplicate activation and focuses the first new entry on the final page`, async () => {
      renderInbox(surface);
      const { load, release } = await startPageLoad();
      expect(document.activeElement).toBe(load);
      await userEvent.keyboard('{Enter} ');
      expect(api.listRequests).toHaveLength(2);

      release();

      await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
      const links = screen.getAllByRole('link');
      expect(links).toHaveLength(PAGE + 1);
      expect(document.activeElement).toBe(links[PAGE]);
      expect(spokenStatus()).not.toContain('Older notifications loaded.');
    });
  }

  test('Load more starts a page request while an unchanged background refresh is pending', async () => {
    renderInbox('page');
    const load = await screen.findByRole('button', { name: 'Load more' });
    const hold = Promise.withResolvers<void>();
    api.holdList = () => hold.promise;
    onTestFinished(() => hold.resolve());
    act(() => {
      void client.invalidateQueries();
    });
    await waitFor(() => expect(api.listRequests).toHaveLength(2));
    expect(api.listRequests[1].cursor).toBeNull();
    load.focus();

    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(api.listRequests).toHaveLength(3));
    expect(api.listRequests[2].cursor).not.toBeNull();
    expect(document.activeElement).toBe(load);
    await userEvent.keyboard('{Enter} ');
    expect(api.listRequests).toHaveLength(3);
    hold.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(document.activeElement).toBe(screen.getAllByRole('link')[PAGE]);
  });

  test('another page keeps the Load more control and focus available, and says older notifications loaded', async () => {
    api.items = notes(2 * PAGE + 1);
    renderInbox('page');
    const { load, release } = await startPageLoad();
    expect(document.activeElement).toBe(load);
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2 * PAGE));
    expect(document.activeElement).toBe(load);
    await waitFor(() => expect(spokenStatus()).toContain('Older notifications loaded.'));
  });

  test('the final page does not steal focus when the reader has moved to another entry, and says older notifications loaded', async () => {
    renderInbox('page');
    const { release } = await startPageLoad();
    const earlier = screen.getAllByRole('link')[0];
    earlier.focus();
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
    expect(document.activeElement).toBe(earlier);
    await waitFor(() => expect(spokenStatus()).toContain('Older notifications loaded.'));
  });

  test('a final page whose notifications all fold into rows already shown focuses the inbox heading', async () => {
    renderInbox('page');
    const { release } = await startPageLoad();
    api.items = api.items.map((item) =>
      item.subject.kind === 'comment_thread' &&
      item.subject.threadId === threadIdFor(`thread-${PAGE}`)
        ? { ...item, subject: { kind: 'comment_thread', threadId: threadIdFor('thread-0') } }
        : item,
    );
    release();

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Inbox' }));
    expect(spokenStatus()).toContain('Older notifications loaded.');
  });

  test('a page load that a mark-read stops says nothing about older notifications and leaves Load more to try again', async () => {
    renderInbox('page');
    const { load } = await startPageLoad();
    const [firstRow] = screen.getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');

    await userEvent.hover(firstRow);
    await userEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );

    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    await waitFor(() => expect(load.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {});
    expect(spokenStatus()).not.toContain('Older notifications loaded.');
    expect(screen.getAllByRole('link')).toHaveLength(PAGE);
    expect(screen.getByRole('button', { name: 'Load more' })).toBe(load);
  });

  test('the status says only the latest event: a new arrival, then older notifications loaded, then another arrival', async () => {
    renderInbox('page');
    await screen.findByRole('button', { name: 'Load more' });
    const arrive = async (label: string, at: number) => {
      api.items = [
        ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor(label) }, latestAt: at }),
        ...api.items,
      ];
      await act(() => client.invalidateQueries());
    };

    await arrive('fresh-1', Date.now() + 60_000);
    await waitFor(() => expect(spokenStatus()).toBe('1 new notification'));

    const pageHeld = Promise.withResolvers<void>();
    onTestFinished(() => pageHeld.resolve());
    api.holdList = () => pageHeld.promise;
    const asked = api.listRequests.length;
    screen.getByRole('button', { name: 'Load more' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(api.listRequests.slice(asked).map(({ cursor }) => cursor !== null)).toEqual([true]),
    );
    const olderPage = new Set([threadIdFor(`thread-${PAGE - 1}`), threadIdFor(`thread-${PAGE}`)]);
    api.items = api.items.map((item) =>
      item.subject.kind === 'comment_thread' && olderPage.has(item.subject.threadId)
        ? { ...item, subject: { kind: 'comment_thread', threadId: threadIdFor('thread-0') } }
        : item,
    );
    pageHeld.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    await waitFor(() => expect(spokenStatus()).toBe('Older notifications loaded.'));

    await arrive('fresh-2', Date.now() + 120_000);
    await waitFor(() => expect(spokenStatus()).toBe('1 new notification'));
  });

  test('a failed page load leaves focus on Load more so the reader can retry', async () => {
    renderInbox('page');
    const { load, release } = await startPageLoad();
    api.failList = true;
    release();

    const failure = await screen.findByRole('alert');
    expect(failure.textContent).toBe("Couldn't load more notifications.");
    expect(document.activeElement).toBe(load);
    expect(within(load).queryByRole('status', { hidden: true })).toBeNull();

    api.failList = false;
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
    expect(document.activeElement).toBe(screen.getAllByRole('link')[PAGE]);
  });
});

describe('inbox pagination after the browser translates the page', () => {
  test('Load more shows its spinner while the page loads, then loads the page', async () => {
    renderInbox('page');
    await screen.findByRole('button', { name: 'Load more' });
    translateTextLikeChrome(document.body);
    const { load, release } = await startPageLoad();

    await waitFor(() =>
      expect(within(load).queryByRole('status', { hidden: true })).not.toBeNull(),
    );
    expect(load.isConnected).toBe(true);
    expect(load.textContent).toBe('Load more');
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
  });
});
