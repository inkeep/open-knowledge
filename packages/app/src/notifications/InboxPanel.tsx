import { Trans, useLingui } from '@lingui/react/macro';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCheck } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from '@/components/ui/base-empty';
import { Label } from '@/components/ui/base-label';
import { Switch } from '@/components/ui/base-switch';
import { Spinner } from '@/components/ui/spinner';
import { InboxLoading } from './InboxLoading';
import { InboxRow, type InboxRowTarget } from './InboxRow';
import type { InboxEntry } from './inbox-entries';
import { InboxHeadingContext } from './inbox-heading';
import { focusFirstEntry, moveEntryFocus, ROW_SELECTOR } from './inbox-keyboard';
import type { NotificationList } from './inbox-list';
import { setInboxUnreadOnly, useInboxUnreadOnly } from './inbox-unread-preference';
import { type NotificationGroup, notificationGroup } from './notification-copy';
import {
  coveredBy,
  entryRead,
  type InboxFilter,
  type InboxRead,
  type InboxScope,
  inboxListOptions,
  markReadMutationOptions,
  type NotificationsSource,
} from './notification-queries';
import { useArrivalAnnouncement } from './use-arrival-announcement';

export type InboxTargetOf = (entry: InboxEntry, markRead: () => Promise<void>) => InboxRowTarget;

interface InboxActions {
  readonly show: (filter: InboxFilter) => void;
  readonly retry: () => void;
  readonly loadMore: () => void;
  readonly markRead: (read: InboxRead) => Promise<void>;
}

export function InboxPanel({
  source,
  scope,
  unread,
  targetOf,
  invitations,
}: {
  readonly source: NotificationsSource;
  readonly scope: InboxScope;
  readonly unread: number | null;
  readonly targetOf: InboxTargetOf;
  readonly invitations?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const unreadOnly = useInboxUnreadOnly();
  const [filter, setFilter] = useState<InboxFilter>(() => ({ ...scope, unread: unreadOnly }));
  if (filter.unread !== unreadOnly) setFilter({ ...filter, unread: unreadOnly });
  const listQuery = useInfiniteQuery(inboxListOptions(source, filter));
  const marking = useMutation(markReadMutationOptions(queryClient, source));
  const headingRef = useRef<HTMLHeadingElement>(null);
  const list: NotificationList =
    listQuery.data === undefined
      ? listQuery.isError
        ? { status: 'failed' }
        : { status: 'loading' }
      : {
          status: 'loaded',
          notifications: listQuery.data.notifications,
          entries: listQuery.data.entries,
          unconfirmedReadIds: listQuery.data.unconfirmedReadIds,
          pages: listQuery.data.pages,
          hasMore: listQuery.hasNextPage,
          more: listQuery.isFetchingNextPage
            ? 'loading'
            : listQuery.isFetchNextPageError
              ? 'failed'
              : 'idle',
          refreshFailed: listQuery.isRefetchError,
        };
  const actions: InboxActions = {
    show: (next) => {
      setFilter(next);
      if (next.unread !== unreadOnly) setInboxUnreadOnly(next.unread);
    },
    retry: () => void listQuery.refetch(),
    loadMore: () => void listQuery.fetchNextPage(),
    markRead: (read) =>
      marking.mutateAsync(read).then(
        () => {},
        () => {},
      ),
  };

  return (
    <InboxHeadingContext value={headingRef}>
      <div data-inbox-panel="" className="flex min-h-0 flex-1 flex-col">
        <InboxHeader actions={actions} filter={filter} headingRef={headingRef} />
        <InboxList
          actions={actions}
          filter={filter}
          list={list}
          targetOf={targetOf}
          headingRef={headingRef}
          invitations={invitations}
        />
        {unread !== null && unread > 0 ? (
          <InboxFooter actions={actions} filter={filter} headingRef={headingRef} />
        ) : null}
      </div>
    </InboxHeadingContext>
  );
}

function focusAfterRead(
  row: HTMLElement | null,
  fallback: RefObject<HTMLElement | null>,
  kept: (row: HTMLElement) => boolean,
): void {
  const rows = Array.from(
    row?.closest('[data-inbox-list]')?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? [],
  );
  const at = row === null ? -1 : rows.indexOf(row);
  const others = at === -1 ? rows : [...rows.slice(at + 1), ...rows.slice(0, at).reverse()];
  focusFirstEntry((row === null ? others : [row, ...others]).filter(kept), fallback);
}

function rowsKeptAfter(
  entries: readonly InboxEntry[],
  read: InboxRead | null,
): (row: HTMLElement) => boolean {
  if (read === null) return () => true;
  const covers = coveredBy(read);
  const removed = new Set(entries.filter(covers).map((entry) => entry.key));
  return (row) => !removed.has(row.dataset.entryKey ?? '');
}

function InboxHeader({
  actions,
  filter,
  headingRef,
}: {
  readonly actions: InboxActions;
  readonly filter: InboxFilter;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const unreadId = useId();

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-3 border-b py-2.5 ps-4 pe-3">
      <div className="me-auto shrink-0">
        <h2 ref={headingRef} tabIndex={-1} className="font-medium text-base outline-none">
          <Trans>Inbox</Trans>
        </h2>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        <Switch
          id={unreadId}
          size="sm"
          checked={filter.unread}
          onCheckedChange={(checked) => actions.show({ ...filter, unread: checked })}
        />
        <Label htmlFor={unreadId} className="font-normal text-muted-foreground text-xs">
          <Trans>Unread</Trans>
        </Label>
      </div>
    </div>
  );
}

function InboxFooter({
  actions,
  filter,
  headingRef,
}: {
  readonly actions: InboxActions;
  readonly filter: InboxFilter;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <div className="shrink-0 px-1.5 pt-1 pb-1.5">
      <Button
        variant="ghost"
        size="xs"
        className="w-full font-normal"
        onClick={(event) => {
          const list = event.currentTarget
            .closest('[data-inbox-panel]')
            ?.querySelector<HTMLElement>('[data-inbox-list]');
          focusAfterRead(
            list?.querySelector<HTMLElement>(ROW_SELECTOR) ?? null,
            headingRef,
            () => !filter.unread,
          );
          void actions.markRead({ workspaceId: filter.workspaceId });
        }}
      >
        <CheckCheck aria-hidden="true" className="size-3.5" />
        <Trans>Mark all as read</Trans>
      </Button>
    </div>
  );
}

function groupEntries(
  entries: readonly InboxEntry[],
  now: number,
): readonly { readonly group: NotificationGroup; readonly entries: InboxEntry[] }[] {
  const today: InboxEntry[] = [];
  const earlier: InboxEntry[] = [];
  for (const entry of entries)
    (notificationGroup(entry, now) === 'today' ? today : earlier).push(entry);
  return [
    { group: 'today' as const, entries: today },
    { group: 'earlier' as const, entries: earlier },
  ].filter((section) => section.entries.length > 0);
}

function InboxList({
  actions,
  filter,
  list,
  targetOf,
  headingRef,
  invitations,
}: {
  readonly actions: InboxActions;
  readonly filter: InboxFilter;
  readonly list: NotificationList;
  readonly targetOf: InboxTargetOf;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly invitations: ReactNode;
}) {
  const { t } = useLingui();
  const [now] = useState(() => Date.now());
  const [status, setStatus] = useState({ text: '', seq: 0 });
  const announce = (text: string) => setStatus((last) => ({ text, seq: last.seq + 1 }));
  useArrivalAnnouncement(list, filter, announce);
  const groupId = useId();
  const groupLabel = (group: NotificationGroup) => (group === 'today' ? t`Today` : t`Earlier`);
  const listRef = useRef<HTMLDivElement>(null);
  const paginationFocus = useRef<{
    filter: InboxFilter;
    pages: number;
    keys: Set<string>;
  } | null>(null);

  useEffect(() => {
    const pending = paginationFocus.current;
    if (pending === null) return;
    if (pending.filter !== filter || list.status !== 'loaded') {
      paginationFocus.current = null;
      return;
    }
    if (list.more === 'loading') return;
    paginationFocus.current = null;
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? []);
    const added = rows.filter((row) => !pending.keys.has(row.dataset.entryKey ?? ''));
    const focusMoves = !list.hasMore && document.activeElement === document.body;
    if (focusMoves) focusFirstEntry(added, headingRef);
    if (list.more === 'idle' && list.pages > pending.pages && !(focusMoves && added.length > 0))
      setStatus((last) => ({ text: t`Older notifications loaded.`, seq: last.seq + 1 }));
  }, [filter, list, headingRef, t]);

  return (
    <>
      <div role="status" className="sr-only">
        <span key={status.seq}>{status.text}</span>
      </div>
      <div className="subtle-scrollbar scroll-fade-mask flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1.5 pb-1.5">
        {invitations}
        {list.status === 'loading' ? (
          <InboxLoading />
        ) : list.status === 'failed' ? (
          <Empty role="alert" className="gap-3 px-4 py-6">
            <EmptyHeader>
              <EmptyTitle className="text-sm">
                <Trans>Couldn't load notifications.</Trans>
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={actions.retry}>
                <Trans>Try again</Trans>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <>
            {list.refreshFailed ? (
              <div className="flex items-center justify-between gap-2 px-2 py-2 text-muted-foreground text-xs">
                <p>
                  <Trans>Couldn't refresh notifications.</Trans>
                </p>
                <Button variant="ghost" size="sm" onClick={actions.retry}>
                  <Trans>Try again</Trans>
                </Button>
              </div>
            ) : null}
            {list.entries.length === 0 ? (
              list.hasMore ? null : (
                <div className="flex flex-1 flex-col items-center justify-center gap-1 px-4 py-8 text-center">
                  <p className="font-normal text-muted-foreground text-sm">
                    {filter.unread ? (
                      <Trans>You're all caught up!</Trans>
                    ) : (
                      <Trans>No notifications yet.</Trans>
                    )}
                  </p>
                </div>
              )
            ) : (
              <div ref={listRef} onKeyDown={moveEntryFocus} role="none" data-inbox-list="">
                {groupEntries(list.entries, now).map((section) => (
                  <section key={section.group} aria-labelledby={`${groupId}-${section.group}`}>
                    <h3
                      id={`${groupId}-${section.group}`}
                      className="px-2 pt-2.5 pb-1 font-medium font-mono text-[10.5px] text-muted-foreground uppercase tracking-widest"
                    >
                      {groupLabel(section.group)}
                    </h3>
                    <ul className="flex flex-col">
                      {section.entries.map((entry) => {
                        const read = entry.unreadNotificationIds.some((id) =>
                          list.unconfirmedReadIds.has(id),
                        )
                          ? null
                          : entryRead(entry, filter);
                        const markRead = () =>
                          read !== null ? actions.markRead(read) : Promise.resolve();
                        return (
                          <li key={entry.key}>
                            <InboxRow
                              entry={entry}
                              entryKey={entry.key}
                              now={now}
                              target={targetOf(entry, markRead)}
                              onMarkRead={
                                read === null
                                  ? undefined
                                  : (row) => {
                                      focusAfterRead(
                                        row,
                                        headingRef,
                                        filter.unread
                                          ? rowsKeptAfter(list.entries, read)
                                          : () => true,
                                      );
                                      void markRead();
                                    }
                              }
                            />
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            )}
            {list.more === 'failed' ? (
              <p role="alert" className="px-2 pt-1 text-muted-foreground text-xs">
                <Trans>Couldn't load more notifications.</Trans>
              </p>
            ) : null}
            {!list.hasMore ? null : (
              <div className="flex justify-center py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  aria-disabled={list.more === 'loading' || undefined}
                  onClick={() => {
                    if (list.more === 'loading' || paginationFocus.current !== null) return;
                    paginationFocus.current = {
                      filter,
                      pages: list.pages,
                      keys: new Set(list.entries.map((entry) => entry.key)),
                    };
                    actions.loadMore();
                  }}
                >
                  {list.more === 'loading' ? <Spinner aria-hidden="true" /> : null}
                  <span>
                    <Trans>Load more</Trans>
                  </span>
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
