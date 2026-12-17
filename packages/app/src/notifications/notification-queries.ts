import {
  classifyPublicApiError,
  isPublicApiRouteNotFound,
  MAX_MARK_READ_NOTIFICATION_IDS,
  notificationSubject,
  onlyCloudBrain,
  paginate,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import {
  type InfiniteData,
  infiniteQueryOptions,
  MutationObserver,
  type MutationOptions,
  type Query,
  type QueryClient,
  type QueryState,
  queryOptions,
  replaceEqualDeep,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { tabSessionId } from '@/editor/tab-identity';
import { accountQueryPrefix } from '@/lib/data/query-client';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { type InboxEntry, inboxEntries } from './inbox-entries';
import { reportMarkReadFailure } from './inbox-list';
import {
  connectForLookup,
  lookupRecoveryInterval,
  lookupRefetchOnReconnect,
  lookupRetry,
} from './inbox-lookup';
import type {
  NotificationItem,
  NotificationListAnswer,
  NotificationsApi,
} from './notifications-client';

const NOTIFICATIONS_MAX_AGE_MS = 60_000;
export const NOTIFICATIONS_READ_CHANNEL = 'ok-notifications-read-v2';

const INBOX_PAGE_SIZE = 50;
// precedent #project-scope-as-one-unit app-wide: orders inbox requests across brain switches and contains no project data.
let inboxReadOrder = 0;

interface InboxPage extends NotificationListAnswer {
  readonly startedAt: number;
  readonly unconfirmedReadIds?: readonly string[];
}

export interface NotificationsSource {
  readonly accountId: string;
  readonly connect: () => Promise<NotificationsApi>;
  readonly onRead?: () => void;
}

export interface InboxScope {
  readonly workspaceId: string;
}

export interface InboxFilter extends InboxScope {
  readonly unread: boolean;
}

export function notificationKeys(accountId: string) {
  const all = [accountQueryPrefix(accountId), 'notifications'] as const;
  return {
    all,
    unreadCount: (workspaceId: string | null) => [...all, 'unread-count', workspaceId] as const,
    unreadCountsEverywhere: [...all, 'unread-counts'] as const,
    unreadCounts: (workspaceId: string | null) => [...all, 'unread-counts', workspaceId] as const,
    lists: [...all, 'list'] as const,
    list: (filter: InboxFilter) => [...all, 'list', filter.workspaceId, filter.unread] as const,
  };
}

function inboxLookupKeys(accountId: string) {
  const all = [accountQueryPrefix(accountId), 'inbox-lookup'] as const;
  return {
    brainWorkspace: (brainId: string) => [...all, 'brain-workspace', brainId] as const,
    workspaceBrains: (workspaceId: string) => [...all, 'workspace-brains', workspaceId] as const,
  };
}

const COUNT_WITHOUT_ACCOUNT = ['notifications', 'unread-count', 'no-account'] as const;

class CountMissing extends Error {
  constructor() {
    super('A notification count read answered without the count it asked for.');
    this.name = 'CountMissing';
  }
}

async function readUnreadCount(
  api: NotificationsApi,
  workspaceId: string | null,
  signal: AbortSignal,
): Promise<number> {
  const { totalCount } = await api.list(
    {
      unread: true,
      ...(workspaceId === null ? {} : { workspaceId }),
      limit: 0,
      includeTotalCount: true,
    },
    { signal },
  );
  if (totalCount === undefined) throw new CountMissing();
  return totalCount;
}

export function unreadCountOptions(source: NotificationsSource | null, workspaceId: string | null) {
  return queryOptions({
    queryKey:
      source === null
        ? [...COUNT_WITHOUT_ACCOUNT, workspaceId]
        : notificationKeys(source.accountId).unreadCount(workspaceId),
    queryFn: async ({ signal }): Promise<number> => {
      if (source === null) throw new Error('Unread counts are read only for a signed-in account.');
      return readUnreadCount(await source.connect(), workspaceId, signal);
    },
    enabled: source !== null,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
    refetchInterval: NOTIFICATIONS_MAX_AGE_MS,
    meta: { diagnostic: 'notification count' },
  });
}

export interface UnreadCounts {
  readonly total: number;
  readonly workspace: number;
}

export function unreadCountsOptions(source: NotificationsSource, workspaceId: string | null) {
  return queryOptions({
    queryKey: notificationKeys(source.accountId).unreadCounts(workspaceId),
    queryFn: async ({ signal }): Promise<UnreadCounts> => {
      const api = await source.connect();
      const [total, workspace] = await Promise.all([
        readUnreadCount(api, null, signal),
        workspaceId === null ? 0 : readUnreadCount(api, workspaceId, signal),
      ]);
      return { total, workspace };
    },
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
    refetchInterval: NOTIFICATIONS_MAX_AGE_MS,
    meta: { diagnostic: 'notification counts' },
  });
}

export function workspaceHasNoUnread(
  client: QueryClient,
  accountId: string,
  counts: QueryState<UnreadCounts> | undefined,
) {
  return (
    counts?.status === 'success' &&
    counts.fetchStatus === 'idle' &&
    !counts.isInvalidated &&
    counts.data?.workspace === 0 &&
    !readBursts.get(client)?.has(accountId)
  );
}

export function initialWorkspaceUnreadCount(
  client: QueryClient,
  accountId: string,
  currentWorkspaceId: string | null,
) {
  const counts = client.getQueryState<UnreadCounts>(
    notificationKeys(accountId).unreadCounts(currentWorkspaceId),
  );
  if (counts?.data?.total !== 0 || !workspaceHasNoUnread(client, accountId, counts))
    return undefined;
  return { initialData: 0, initialDataUpdatedAt: counts.dataUpdatedAt };
}

export function inboxListOptions(source: NotificationsSource, filter: InboxFilter) {
  return infiniteQueryOptions({
    queryKey: notificationKeys(source.accountId).list(filter),
    queryFn: async ({ pageParam, signal }): Promise<InboxPage> => {
      const startedAt = ++inboxReadOrder;
      const answer = await (await source.connect()).list(
        {
          workspaceId: filter.workspaceId,
          unread: filter.unread,
          ...(pageParam === null ? {} : { cursor: pageParam }),
          limit: INBOX_PAGE_SIZE,
        },
        { signal },
      );
      return { ...answer, startedAt };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
    meta: { diagnostic: 'notification list' },
    select: (data) => {
      const notifications = data.pages.flatMap((page) => page.items);
      return {
        notifications,
        entries: inboxEntries(notifications),
        pages: data.pages.length,
        unconfirmedReadIds: new Set(data.pages.flatMap((page) => page.unconfirmedReadIds ?? [])),
      };
    },
  });
}

const BRAIN_WORKSPACE_WITHOUT_ACCOUNT = ['inbox-lookup', 'brain-workspace', 'no-account'] as const;

export function brainWorkspaceOptions(accountId: string | null, brainId: string) {
  return queryOptions({
    queryKey:
      accountId === null
        ? BRAIN_WORKSPACE_WITHOUT_ACCOUNT
        : inboxLookupKeys(accountId).brainWorkspace(brainId),
    queryFn: async ({ signal }) => {
      if (accountId === null)
        throw new Error('The workspace of a brain is looked up only for an account.');
      return onlyCloudBrain(await (await connectForLookup()).brains.get({ brainId }, { signal }))
        .workspaceId;
    },
    enabled: accountId !== null,
    networkMode: 'offlineFirst',
    retry: lookupRetry,
    refetchInterval: lookupRecoveryInterval,
    refetchOnReconnect: lookupRefetchOnReconnect,
    staleTime: Number.POSITIVE_INFINITY,
    meta: { diagnostic: 'inbox brain workspace' },
  });
}

export interface WorkspaceBrain {
  readonly brainId: string;
  readonly name: string;
}

export function workspaceBrainsOptions(accountId: string, workspaceId: string) {
  return queryOptions({
    queryKey: inboxLookupKeys(accountId).workspaceBrains(workspaceId),
    queryFn: async ({ signal }): Promise<readonly WorkspaceBrain[]> => {
      const client = await connectForLookup();
      const found: WorkspaceBrain[] = [];
      for await (const brain of paginate((input) => client.brains.list(input, { signal }), {
        workspaceId,
      }))
        found.push({ brainId: brain.id, name: brain.name });
      return found;
    },
    networkMode: 'offlineFirst',
    retry: lookupRetry,
    refetchInterval: lookupRecoveryInterval,
    refetchOnReconnect: lookupRefetchOnReconnect,
    meta: { diagnostic: 'inbox workspace brains' },
  });
}

type InboxPlace = Pick<InboxEntry, 'workspaceId' | 'brainId' | 'subject' | 'unreadNotificationIds'>;

export type InboxRead =
  | {
      readonly notificationIds: readonly string[];
      readonly fromList?: InboxFilter;
      readonly threadId?: never;
      readonly brainId?: never;
      readonly workspaceId?: never;
    }
  | {
      readonly threadId: string;
      readonly brainId: string;
      readonly notificationIds?: never;
      readonly fromList?: never;
      readonly workspaceId?: never;
    }
  | {
      readonly workspaceId: string;
      readonly notificationIds?: never;
      readonly fromList?: never;
      readonly threadId?: never;
      readonly brainId?: never;
    };

export function entryRead(entry: InboxEntry, fromList?: InboxFilter): InboxRead | null {
  return entry.unreadNotificationIds.length === 0
    ? null
    : {
        notificationIds: entry.unreadNotificationIds,
        ...(fromList === undefined ? {} : { fromList }),
      };
}

export function coveredBy(read: InboxRead): (place: InboxPlace) => boolean {
  if (read.workspaceId !== undefined) return (place) => place.workspaceId === read.workspaceId;
  if (read.threadId !== undefined)
    return (place) =>
      place.brainId === read.brainId &&
      place.subject?.kind === 'comment_thread' &&
      place.subject.id === read.threadId;
  const ids = new Set(read.notificationIds);
  return (place) =>
    place.unreadNotificationIds.length > 0 &&
    place.unreadNotificationIds.every((id) => ids.has(id));
}

function placeOf(item: NotificationItem): InboxPlace {
  return {
    workspaceId: item.workspaceId,
    brainId: item.brainId,
    subject: notificationSubject(item),
    unreadNotificationIds: item.readAt === null ? [item.id] : [],
  };
}

type InboxPages = InfiniteData<InboxPage>;
type InboxCount = number | UnreadCounts;

interface CountSnapshot {
  readonly query: Query;
  readonly before: InboxCount;
  readonly firstAttempt: number;
  projected: InboxCount;
  updates: number;
}

interface PartialReadCount {
  readonly notificationIds: readonly string[];
  readonly workspaceId: string;
  readonly marked: number;
}

interface ReadAttempt {
  readonly read: InboxRead;
  readonly candidates: ReadonlyMap<string, NotificationItem>;
  readonly startedAt: number;
  readonly confirmed: Set<string>;
  readonly unconfirmed: Set<string>;
  readonly partialCounts: PartialReadCount[];
  unconfirmedScope: ((place: InboxPlace) => boolean) | undefined;
  reconciling: boolean;
  finishedAt: number | undefined;
}

interface ReadBurst {
  readonly pages: Map<number, InboxPage>;
  readonly counts: Map<Query, CountSnapshot>;
  readonly attempts: ReadAttempt[];
  settleTimer: ReturnType<typeof setTimeout> | undefined;
  settling: boolean;
}

// precedent #project-scope-as-one-unit app-wide: pending notification writes settle by query client and account across brain switches.
const readBursts = new WeakMap<QueryClient, Map<string, ReadBurst>>();

function accountReadBursts(queryClient: QueryClient): Map<string, ReadBurst> {
  const existing = readBursts.get(queryClient);
  if (existing !== undefined) return existing;
  const bursts = new Map<string, ReadBurst>();
  readBursts.set(queryClient, bursts);
  return bursts;
}

function captureCountSnapshots(
  queryClient: QueryClient,
  accountId: string,
  burst: ReadBurst,
): void {
  const queries = queryClient
    .getQueryCache()
    .findAll({ queryKey: notificationKeys(accountId).all });
  for (const query of queries) {
    const { data, dataUpdateCount: updates } = query.state;
    if (burst.counts.get(query)?.updates === updates) continue;
    const count =
      typeof data === 'number'
        ? data
        : query.queryKey[2] === 'unread-counts'
          ? queryClient.getQueryData<UnreadCounts>(query.queryKey)
          : undefined;
    if (count !== undefined)
      burst.counts.set(query, {
        query,
        before: count,
        firstAttempt: burst.attempts.length,
        projected: count,
        updates,
      });
  }
}

function cachedReadCandidates(
  queryClient: QueryClient,
  accountId: string,
  burst: ReadBurst,
  read: InboxRead,
): Map<string, NotificationItem> {
  const covers = coveredBy(read);
  const pages = queryClient
    .getQueriesData<InboxPages>({ queryKey: notificationKeys(accountId).lists })
    .flatMap(([, data]) => data?.pages.map((page) => burst.pages.get(page.startedAt) ?? page) ?? [])
    .sort((left, right) => left.startedAt - right.startedAt);
  const candidates = new Map<string, NotificationItem>();
  for (const page of pages) {
    const unconfirmed = new Set(page.unconfirmedReadIds);
    for (const item of page.items) {
      if (item.readAt === null && !unconfirmed.has(item.id) && covers(placeOf(item)))
        candidates.set(item.id, item);
      else candidates.delete(item.id);
    }
  }
  return candidates;
}

function projectReadLists(queryClient: QueryClient, accountId: string, burst: ReadBurst): void {
  for (const [key, data] of queryClient.getQueriesData<InboxPages>({
    queryKey: notificationKeys(accountId).lists,
  })) {
    if (data === undefined) continue;
    const unreadOnly = key.at(-1) === true;
    const pages = data.pages.map((current) => {
      const before = burst.pages.get(current.startedAt) ?? current;
      const { unconfirmedReadIds, ...details } = before;
      const unconfirmed = new Set(unconfirmedReadIds);
      const items = before.items.flatMap((item) => {
        if (item.readAt !== null) return [item];
        let readAt: string | undefined;
        for (const attempt of burst.attempts) {
          if (attempt.finishedAt !== undefined && before.startedAt > attempt.finishedAt) continue;
          const candidate = attempt.candidates.get(item.id);
          if (
            candidate !== undefined &&
            (candidate.updatedAt !== item.updatedAt ||
              candidate.eventName !== item.eventName ||
              candidate.brainId !== item.brainId ||
              candidate.workspaceId !== item.workspaceId)
          )
            continue;
          if (attempt.unconfirmed.has(item.id) || attempt.unconfirmedScope?.(placeOf(item)))
            unconfirmed.add(item.id);
          if (
            candidate !== undefined &&
            (attempt.finishedAt === undefined ||
              attempt.reconciling ||
              attempt.confirmed.has(item.id))
          )
            readAt = new Date(attempt.startedAt).toISOString();
        }
        if (readAt === undefined) return [item];
        unconfirmed.delete(item.id);
        return unreadOnly ? [] : [{ ...item, readAt }];
      });
      const page = replaceEqualDeep(current, {
        ...details,
        items,
        ...(unconfirmed.size > 0 ? { unconfirmedReadIds: [...unconfirmed] } : {}),
      });
      if (page !== current) burst.pages.set(before.startedAt, before);
      return page;
    });
    if (pages.every((page, index) => page === data.pages[index])) continue;
    const projected = { ...data, pages };
    const query = queryClient.getQueryCache().find({ queryKey: key });
    if (query?.state.status === 'error') query.setState({ data: projected });
    else queryClient.setQueryData<InboxPages>(key, projected);
  }
}

function projectReadCounts(queryClient: QueryClient, burst: ReadBurst): void {
  const groups = new Map<number, CountSnapshot[]>();
  for (const snapshot of burst.counts.values()) {
    const { query, updates, firstAttempt } = snapshot;
    if (
      queryClient.getQueryCache().get(query.queryHash) !== query ||
      query.state.dataUpdateCount !== updates
    )
      continue;
    const group = groups.get(firstAttempt);
    if (group === undefined) groups.set(firstAttempt, [snapshot]);
    else group.push(snapshot);
  }
  for (const [firstAttempt, counts] of groups)
    projectCountGroup(queryClient, counts, burst.attempts.slice(firstAttempt));
}

function projectCountGroup(
  queryClient: QueryClient,
  counts: readonly CountSnapshot[],
  attempts: readonly ReadAttempt[],
): void {
  const cleared = new Map<string, NotificationItem>();
  const optimisticWorkspaces = new Set<string>();
  const partialCounts = attempts.flatMap((attempt) => attempt.partialCounts);
  for (const attempt of attempts) {
    if (
      (attempt.finishedAt === undefined || attempt.reconciling) &&
      attempt.read.workspaceId !== undefined
    )
      optimisticWorkspaces.add(attempt.read.workspaceId);
    for (const [id, item] of attempt.candidates)
      if (attempt.finishedAt === undefined || attempt.reconciling || attempt.confirmed.has(id))
        cleared.set(id, item);
  }

  const loweredIn = new Map<string, number>();
  const lowerIn = (workspaceId: string, by: number) =>
    loweredIn.set(workspaceId, (loweredIn.get(workspaceId) ?? 0) + by);
  for (const item of cleared.values()) lowerIn(item.workspaceId, 1);
  const partialUses = new Map<string, number>();
  for (const { notificationIds } of partialCounts)
    for (const id of notificationIds) partialUses.set(id, (partialUses.get(id) ?? 0) + 1);
  for (const { notificationIds, workspaceId, marked } of partialCounts)
    if (notificationIds.every((id) => !cleared.has(id) && partialUses.get(id) === 1))
      lowerIn(workspaceId, marked);

  const pendingWorkspaceCounts = new Map<string, number>();
  for (const { before, query } of counts) {
    const workspaceId = query.queryKey.at(-1);
    if (typeof workspaceId !== 'string' || !optimisticWorkspaces.has(workspaceId)) continue;
    if (typeof before !== 'number') pendingWorkspaceCounts.set(workspaceId, before.workspace);
    else if (!pendingWorkspaceCounts.has(workspaceId))
      pendingWorkspaceCounts.set(workspaceId, before);
  }
  for (const [workspaceId, count] of pendingWorkspaceCounts) loweredIn.set(workspaceId, count);

  const loweredTotal = [...loweredIn.values()].reduce((sum, by) => sum + by, 0);
  const lower = (count: number, by: number) => Math.max(0, count - by);
  for (const snapshot of counts) {
    const { before, query, projected } = snapshot;
    const key = query.queryKey;
    const workspaceId = key.at(-1);
    const clearingWorkspace =
      typeof workspaceId === 'string' && optimisticWorkspaces.has(workspaceId);
    const lowered = typeof workspaceId === 'string' ? (loweredIn.get(workspaceId) ?? 0) : 0;
    const next = replaceEqualDeep(
      projected,
      typeof before === 'number'
        ? clearingWorkspace
          ? 0
          : lower(before, workspaceId === null ? loweredTotal : lowered)
        : { total: lower(before.total, loweredTotal), workspace: lower(before.workspace, lowered) },
    );
    if (next !== projected) {
      snapshot.projected = queryClient.setQueryData<InboxCount>(key, next) ?? next;
      snapshot.updates = query.state.dataUpdateCount;
    }
  }
}

function recordIdResult(attempt: ReadAttempt, notificationIds: readonly string[], marked: number) {
  if (marked === notificationIds.length) {
    for (const id of notificationIds) {
      if (attempt.candidates.has(id)) attempt.confirmed.add(id);
      else attempt.unconfirmed.add(id);
    }
    return;
  }
  for (const id of notificationIds) attempt.unconfirmed.add(id);
  const workspaceId = attempt.candidates.get(notificationIds[0] ?? '')?.workspaceId;
  if (
    marked > 0 &&
    workspaceId !== undefined &&
    notificationIds.every((id) => attempt.candidates.get(id)?.workspaceId === workspaceId)
  )
    attempt.partialCounts.push({ notificationIds, marked, workspaceId });
}

function hasUnconfirmedIds(
  queryClient: QueryClient,
  accountId: string,
  read: Extract<InboxRead, { notificationIds: readonly string[] }>,
): boolean {
  const keys = notificationKeys(accountId);
  const queryKey = read.fromList === undefined ? keys.lists : keys.list(read.fromList);
  const ids = new Set(read.notificationIds);
  return queryClient
    .getQueriesData<InboxPages>({ queryKey })
    .some(([, data]) =>
      data?.pages.some((page) => page.unconfirmedReadIds?.some((id) => ids.has(id))),
    );
}

function announceRead(accountId: string): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
  try {
    channel.postMessage({ accountId, tab: tabSessionId });
  } finally {
    channel.close();
  }
}

export function markReadMutationOptions(
  queryClient: QueryClient,
  source: NotificationsSource,
): MutationOptions<unknown, Error, InboxRead> {
  const { accountId } = source;
  const keys = notificationKeys(accountId);
  const mutationKey = [...keys.all, 'mark-read'];
  const accountBursts = accountReadBursts(queryClient);
  const cancelPendingLists = ({ emptyListsOnly = false } = {}) => {
    const pendingLists = new Set(
      queryClient.getQueryCache().findAll({
        queryKey: keys.lists,
        predicate: ({ state }) =>
          state.fetchStatus !== 'idle' && (!emptyListsOnly || state.data === undefined),
      }),
    );
    if (pendingLists.size > 0)
      void queryClient.cancelQueries({ predicate: (query) => pendingLists.has(query) });
    return pendingLists;
  };
  const finishBurst = (burst: ReadBurst) => {
    if (accountBursts.get(accountId) !== burst) return;
    for (const attempt of burst.attempts) attempt.reconciling = false;
    projectReadLists(queryClient, accountId, burst);
    projectReadCounts(queryClient, burst);
    accountBursts.delete(accountId);
  };
  const burstOf = (): ReadBurst => {
    const existing = accountBursts.get(accountId);
    if (existing !== undefined) {
      if (!existing.settling) return existing;
      finishBurst(existing);
    }
    const burst: ReadBurst = {
      pages: new Map(),
      counts: new Map(),
      attempts: [],
      settleTimer: undefined,
      settling: false,
    };
    accountBursts.set(accountId, burst);
    return burst;
  };
  const settleBurst = () => {
    const burst = accountBursts.get(accountId);
    if (burst === undefined || burst.settling || queryClient.isMutating({ mutationKey }) > 0)
      return;
    cancelPendingLists({ emptyListsOnly: true });
    if (burst.attempts.some(({ reconciling }) => reconciling)) {
      burst.settling = true;
      void queryClient.invalidateQueries({ queryKey: keys.all }).finally(() => finishBurst(burst));
      return;
    }
    finishBurst(burst);
    void queryClient.invalidateQueries({ queryKey: keys.all });
  };
  return {
    mutationKey,
    mutationFn: async (read) => {
      if (read.notificationIds !== undefined && hasUnconfirmedIds(queryClient, accountId, read))
        return;
      await queryClient.cancelQueries({ queryKey: keys.all });
      if (read.notificationIds !== undefined && hasUnconfirmedIds(queryClient, accountId, read))
        return;
      const burst = burstOf();
      captureCountSnapshots(queryClient, accountId, burst);
      const attempt: ReadAttempt = {
        read,
        candidates: cachedReadCandidates(queryClient, accountId, burst, read),
        startedAt: Date.now(),
        confirmed: new Set(),
        unconfirmed: new Set(),
        partialCounts: [],
        unconfirmedScope: undefined,
        reconciling: false,
        finishedAt: undefined,
      };
      burst.attempts.push(attempt);
      projectReadLists(queryClient, accountId, burst);
      projectReadCounts(queryClient, burst);
      let didMark = false;
      let pendingIds: readonly string[] = [];
      try {
        const api = await source.connect();
        if (read.notificationIds !== undefined) {
          for (let i = 0; i < read.notificationIds.length; i += MAX_MARK_READ_NOTIFICATION_IDS) {
            const notificationIds = read.notificationIds.slice(
              i,
              i + MAX_MARK_READ_NOTIFICATION_IDS,
            );
            pendingIds = notificationIds;
            const answer = await api.markRead({ kind: 'notifications', notificationIds });
            pendingIds = [];
            didMark ||= answer.marked > 0;
            recordIdResult(attempt, notificationIds, answer.marked);
          }
          return;
        }
        const { marked } = await api.markRead(
          read.threadId !== undefined
            ? { kind: 'thread', threadId: read.threadId, brainId: read.brainId }
            : { kind: 'workspace', workspaceId: read.workspaceId },
        );
        didMark = marked > 0;
        attempt.reconciling = didMark;
        attempt.unconfirmedScope = coveredBy(read);
      } catch (error) {
        const failure = classifyPublicApiError(error);
        if (publicApiChangeMayHaveApplied(failure))
          for (const id of pendingIds) attempt.unconfirmed.add(id);
        if (read.threadId === undefined) throw error;
        if (
          failure.source !== 'api' ||
          !failure.defined ||
          failure.code !== 'NOT_FOUND' ||
          isPublicApiRouteNotFound(error)
        )
          throw error;
      } finally {
        attempt.finishedAt = ++inboxReadOrder;
        const interruptedLists =
          attempt.unconfirmed.size > 0 || attempt.unconfirmedScope !== undefined
            ? cancelPendingLists()
            : undefined;
        projectReadLists(queryClient, accountId, burst);
        projectReadCounts(queryClient, burst);
        if (
          interruptedLists !== undefined &&
          interruptedLists.size > 0 &&
          queryClient.isMutating({ mutationKey }) > 1
        )
          void queryClient.invalidateQueries({ predicate: (query) => interruptedLists.has(query) });
        if (didMark) {
          announceRead(accountId);
          source.onRead?.();
        }
      }
    },
    networkMode: 'offlineFirst',
    retry: false,
    meta: { reportFailure: reportMarkReadFailure },
    onSettled: () => {
      const burst = accountBursts.get(accountId);
      if (burst === undefined) return;
      clearTimeout(burst.settleTimer);
      burst.settleTimer = setTimeout(settleBurst, 0);
    },
  };
}

export function markNotificationsRead(
  queryClient: QueryClient,
  source: NotificationsSource,
  read: InboxRead,
): Promise<void> {
  return new MutationObserver(queryClient, markReadMutationOptions(queryClient, source))
    .mutate(read)
    .then(
      () => {},
      () => {},
    );
}

export function useNotificationsLive(source: NotificationsSource | null): void {
  const queryClient = useQueryClient();
  const accountId = source?.accountId ?? null;
  useEffect(() => {
    if (accountId === null) return;
    const keys = notificationKeys(accountId);
    const refresh = () => void queryClient.invalidateQueries({ queryKey: keys.all });
    const stopDocuments = subscribeToDocumentsChanged((channels) => {
      if (channels.includes('notifications')) refresh();
    });
    const channel =
      typeof BroadcastChannel === 'undefined'
        ? null
        : new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
    if (channel !== null)
      channel.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (
          data !== null &&
          typeof data === 'object' &&
          'accountId' in data &&
          data.accountId === accountId &&
          !('tab' in data && data.tab === tabSessionId)
        )
          refresh();
      };
    return () => {
      stopDocuments();
      channel?.close();
    };
  }, [queryClient, accountId]);
}
