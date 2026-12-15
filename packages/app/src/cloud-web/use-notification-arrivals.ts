import { type QueryKey, useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef } from 'react';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { workspaceReads } from '@/lib/data/settings-keys';
import { notificationKeys } from '@/notifications/notification-queries';
import {
  type ArrivedEntry,
  arrivedEntries,
  membershipRefreshFor,
  type QuietNotification,
  type ShellArrivalsRead,
  sharesFileWithReader,
} from './new-notifications';
import type { SharedFile } from './shared-files';
import { readShellQuery, shellQueries, watchPausedOffline } from './shell-data';
import {
  matchesShellBrain,
  type ShellBrain,
  type ShellBrainIdentity,
  shellBrains,
} from './shell-lists';

export interface NotificationArrival {
  readonly workspaceId: string;
  readonly entries: readonly ArrivedEntry[];
  readonly count: number;
  readonly overflowed: boolean;
  readonly brains: readonly ShellBrain[] | null;
  readonly sharedFiles: readonly SharedFile[];
}

type ShellQueries = ReturnType<typeof shellQueries>;

function listsEveryBrain(
  brains: readonly ShellBrain[] | null,
  entries: readonly ArrivedEntry[],
): boolean {
  return entries.every(
    (entry) =>
      entry.brainId === null ||
      entry.subject.kind === 'document' ||
      brains?.some((brain) => brain.brainId === entry.brainId) === true,
  );
}

async function brainsForArrival(
  queries: ShellQueries,
  workspaceId: string,
  entries: readonly ArrivedEntry[],
): Promise<readonly ShellBrain[] | null> {
  const options = queries.brains(workspaceId);
  const cachedPage = queryClient.getQueryData(options.queryKey);
  const cached = cachedPage === undefined ? null : shellBrains(cachedPage);
  if (listsEveryBrain(cached, entries)) return cached;
  return readShellQuery({ ...options, staleTime: 0 }).then(shellBrains, () => cached);
}

function cachedSharedFiles(accountId: string): readonly SharedFile[] {
  return queryClient.getQueryData(shellQueries(accountId).sharedFiles().queryKey)?.items ?? [];
}

function listsEveryFile(files: readonly SharedFile[], entries: readonly ArrivedEntry[]): boolean {
  return entries.every(
    (entry) =>
      entry.subject.kind !== 'document' || files.some((file) => file.id === entry.subject.id),
  );
}

async function readOrOfflinePause(read: Promise<void>, queryKey: QueryKey): Promise<void> {
  let stopWatching = () => {};
  const pausedOffline = new Promise<void>((resolve) => {
    stopWatching = watchPausedOffline(queryKey, resolve);
  });
  try {
    await Promise.race([read, pausedOffline]);
  } finally {
    stopWatching();
  }
}

async function sharedFilesForArrival(
  accountId: string,
  entries: readonly ArrivedEntry[],
  sharedFilesRead: Promise<void>,
): Promise<readonly SharedFile[]> {
  if (listsEveryFile(cachedSharedFiles(accountId), entries)) return cachedSharedFiles(accountId);
  await readOrOfflinePause(sharedFilesRead, shellQueries(accountId).sharedFiles().queryKey);
  return cachedSharedFiles(accountId);
}

function ownAgentReplyIn(accountId: string, brainId: string): QuietNotification {
  return (item) =>
    item.eventName === 'comment_reply' &&
    item.brainId === brainId &&
    item.actor !== null &&
    item.createdBy?.userId === accountId;
}

export function useNotificationArrivals({
  accountId,
  workspaceId,
  openBrain,
  onArrival,
}: {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly openBrain: ShellBrainIdentity | null;
  readonly onArrival: (arrival: NotificationArrival) => void;
}): void {
  const feed = useQuery(shellQueries(accountId).newNotifications());
  const handledAt = useRef(feed.dataUpdatedAt);
  const lifetime = useRef<{ live: boolean } | null>(null);
  const arrive = useEffectEvent((read: ShellArrivalsRead, arrival: NotificationArrival) => {
    const openBrainId = arrival.brains?.find((brain) =>
      matchesShellBrain(brain, openBrain),
    )?.brainId;
    const arrived =
      openBrainId === undefined
        ? arrival
        : arrivedEntries(read, workspaceId, ownAgentReplyIn(accountId, openBrainId));
    if (arrived.entries.length > 0) onArrival({ ...arrival, ...arrived });
  });

  useEffect(() => {
    const current = { live: true };
    lifetime.current = current;
    return () => {
      current.live = false;
    };
  }, []);

  useEffect(() => {
    const read = feed.data;
    if (read === undefined || feed.dataUpdatedAt === handledAt.current) return;
    handledAt.current = feed.dataUpdatedAt;
    if (membershipRefreshFor(read, workspaceId).kind === 'workspaces')
      for (const queryKey of workspaceReads(accountId))
        void queryClient.invalidateQueries({ queryKey });
    const sharedFilesRead = sharesFileWithReader(read)
      ? readAgain(queryClient, { queryKey: shellQueries(accountId).sharedFiles().queryKey })
      : Promise.resolve();
    const { entries, count, overflowed } = arrivedEntries(read, workspaceId);
    if (entries.length === 0) return;
    void queryClient.invalidateQueries({ queryKey: notificationKeys(accountId).all });
    const current = lifetime.current;
    const queries = shellQueries(accountId);
    void Promise.all([
      brainsForArrival(queries, workspaceId, entries),
      sharedFilesForArrival(accountId, entries, sharedFilesRead),
    ]).then(([brains, sharedFiles]) => {
      if (current?.live === true)
        arrive(read, { workspaceId, entries, count, overflowed, brains, sharedFiles });
    });
  }, [feed.data, feed.dataUpdatedAt, workspaceId, accountId]);
}
