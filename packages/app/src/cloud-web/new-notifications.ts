import {
  type NotificationEventName,
  type NotificationSubject,
  notificationInterrupts,
} from '@inkeep/openknowledge-core/notifications-api';
import { type ArrivalsRead, notificationSubject } from '@inkeep/openknowledge-core/public-api';
import { compareTimes, msSince } from '@/lib/time';
import { type InboxEntry, inboxEntries } from '@/notifications/inbox-entries';
import type { NotificationItem } from '@/notifications/notifications-client';

export const NEW_NOTIFICATIONS_POLL_MS = 60_000;
const NEW_NOTIFICATION_MAX_AGE_MS = 10 * 60_000;

export interface ShellArrivalsRead extends ArrivalsRead<NotificationItem> {
  readonly serverNow: number | null;
}

function fresh(read: ShellArrivalsRead): readonly NotificationItem[] {
  const { serverNow } = read;
  if (serverNow === null) return [];
  return read.items.filter((item) => {
    const age = msSince(item.updatedAt, serverNow);
    return age !== null && age <= NEW_NOTIFICATION_MAX_AGE_MS;
  });
}

export type QuietNotification = (item: NotificationItem) => boolean;

function interrupts(item: NotificationItem): boolean {
  const subject = notificationSubject(item);
  return subject !== null && notificationInterrupts({ eventName: item.eventName, subject });
}

function admitted(
  read: ShellArrivalsRead,
  workspaceId: string,
  quiet: QuietNotification,
): readonly NotificationItem[] {
  return fresh(read).filter(
    (item) => item.workspaceId === workspaceId && interrupts(item) && !quiet(item),
  );
}

export type MembershipRefresh = { readonly kind: 'none' } | { readonly kind: 'workspaces' };

export function membershipRefreshFor(
  read: ShellArrivalsRead,
  workspaceId: string,
): MembershipRefresh {
  return fresh(read).some(
    (item) => item.eventName === 'membership_added' && item.workspaceId !== workspaceId,
  )
    ? { kind: 'workspaces' }
    : { kind: 'none' };
}

export function sharesFileWithReader(read: ShellArrivalsRead): boolean {
  return read.items.some(
    (item) => item.eventName === ('document_shared' satisfies NotificationEventName),
  );
}

export interface ArrivedEntry extends InboxEntry {
  readonly subject: NotificationSubject;
}

function hasSubject(entry: InboxEntry): entry is ArrivedEntry {
  return entry.subject !== null;
}

const isMention = (item: NotificationItem): boolean => item.eventName === 'comment_mention';

function entriesOf(newestFirst: readonly NotificationItem[]): readonly ArrivedEntry[] {
  const bySubject = new Map<string, NotificationItem[]>();
  for (const item of newestFirst.toReversed()) {
    const subject = notificationSubject(item);
    const key = JSON.stringify([item.brainId, subject?.kind, subject?.id]);
    bySubject.set(key, [item, ...(bySubject.get(key) ?? [])]);
  }
  return [...bySubject.values()]
    .flatMap((group) => {
      const eventName = group.some(isMention) ? 'comment_mention' : group[0]?.eventName;
      return inboxEntries(group.filter((item) => item.eventName === eventName));
    })
    .filter(hasSubject)
    .toSorted((left, right) => compareTimes(left.latestAt, right.latestAt));
}

export interface Arrived {
  readonly entries: readonly ArrivedEntry[];
  readonly count: number;
  readonly overflowed: boolean;
}

export function arrivedEntries(
  read: ShellArrivalsRead,
  workspaceId: string,
  quiet: QuietNotification = () => false,
): Arrived {
  const items = admitted(read, workspaceId, quiet);
  return { entries: entriesOf(items), count: items.length, overflowed: read.overflowed };
}
