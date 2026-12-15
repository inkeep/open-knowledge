import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { compareTimes } from '@/lib/time';
import type { NotificationList } from './inbox-list';
import type { InboxFilter } from './notification-queries';

function newestActivity(list: NotificationList): string | null {
  if (list.status !== 'loaded') return null;
  return list.notifications.reduce<string | null>(
    (newest, { updatedAt }) => (compareTimes(updatedAt, newest) > 0 ? updatedAt : newest),
    null,
  );
}

function filterKey(filter: InboxFilter): string {
  return JSON.stringify([filter.workspaceId, filter.unread]);
}

export function useArrivalAnnouncement(
  list: NotificationList,
  filter: InboxFilter,
  announce: (text: string) => void,
): void {
  const { t } = useLingui();
  const key = filterKey(filter);
  const newest = newestActivity(list);
  const [baseline, setBaseline] = useState<{
    readonly key: string;
    readonly at: string | null;
  } | null>(null);
  if (list.status !== 'loaded') {
    if (baseline !== null && baseline.key !== key) setBaseline(null);
  } else if (baseline === null || baseline.key !== key) {
    setBaseline({ key, at: newest });
  } else if (newest !== null && compareTimes(newest, baseline.at) > 0) {
    const since = baseline.at;
    const arrived = new Set(
      list.notifications
        .filter((notification) => compareTimes(notification.updatedAt, since) > 0)
        .map((notification) => notification.id),
    ).size;
    setBaseline({ key, at: newest });
    announce(t`${plural(arrived, { one: '# new notification', other: '# new notifications' })}`);
  }
}
