import type { NotificationSubject } from '@inkeep/openknowledge-core/notifications-api';
import { notificationSubject } from '@inkeep/openknowledge-core/public-api';
import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { NotificationItem } from './notifications-client';

const ACTORS_PER_ENTRY = 3;

export interface InboxEntry {
  readonly key: string;
  readonly eventName: NotificationItem['eventName'];
  readonly workspaceId: string;
  readonly brainId: string | null;
  readonly title: string | null;
  readonly subject: NotificationSubject | null;
  readonly latestAt: string;
  readonly count: number;
  readonly unreadCount: number;
  readonly unreadNotificationIds: readonly string[];
  readonly actors: readonly WriterCredit[];
}

function entryKey(item: NotificationItem, subject: NotificationSubject | null): string {
  return JSON.stringify(
    subject === null
      ? [item.brainId, null, item.id, item.eventName]
      : [item.brainId, subject.kind, subject.id, item.eventName],
  );
}

function creditKey({ createdBy, actor }: WriterCredit): string {
  return JSON.stringify([createdBy?.userId ?? null, actor === null ? null : actor.name]);
}

interface Building {
  readonly entry: Omit<InboxEntry, 'count' | 'unreadCount' | 'unreadNotificationIds' | 'actors'>;
  count: number;
  readonly unreadNotificationIds: string[];
  readonly actors: Map<string, WriterCredit>;
}

export function inboxEntries(newestFirst: readonly NotificationItem[]): readonly InboxEntry[] {
  const seen = new Set<string>();
  const building = new Map<string, Building>();
  for (const item of newestFirst) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const subject = notificationSubject(item);
    const key = entryKey(item, subject);
    const row = building.get(key) ?? {
      entry: {
        key,
        eventName: item.eventName,
        workspaceId: item.workspaceId,
        brainId: item.brainId,
        title: item.title,
        subject,
        latestAt: item.updatedAt,
      },
      count: 0,
      unreadNotificationIds: [],
      actors: new Map<string, WriterCredit>(),
    };
    building.set(key, row);
    row.count += 1;
    if (item.readAt === null) row.unreadNotificationIds.push(item.id);
    const credit = creditKey(item);
    if (row.actors.size < ACTORS_PER_ENTRY && !row.actors.has(credit))
      row.actors.set(credit, { createdBy: item.createdBy, actor: item.actor });
  }
  return [...building.values()].map((row) => ({
    ...row.entry,
    count: row.count,
    unreadCount: row.unreadNotificationIds.length,
    unreadNotificationIds: row.unreadNotificationIds,
    actors: [...row.actors.values()],
  }));
}
