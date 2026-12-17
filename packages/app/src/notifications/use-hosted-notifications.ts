import { useQuery, useQueryClient } from '@tanstack/react-query';
import { use, useEffect, useEffectEvent, useRef, useSyncExternalStore } from 'react';
import { presentedWorkspaceOf } from '@/cloud-web/file-access';
import {
  getThreadCardFocusRequest,
  subscribeLinkedThreadShown,
  subscribeOpenThread,
} from '@/comments/thread-bus';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { useDocumentContext } from '@/editor/DocumentContext';
import {
  getBrowserBrainId,
  getCloudBrain,
  getControlPlane,
  isDesktopPage,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';
import {
  brainWorkspaceOptions,
  markNotificationsRead,
  type NotificationsSource,
  notificationKeys,
  type UnreadCounts,
  unreadCountOptions,
  useNotificationsLive,
  workspaceHasNoUnread,
} from './notification-queries';
import { connectNotifications } from './notifications-client';

function hostedBrainId(): string | null {
  if (getControlPlane().kind !== 'cloud') return null;
  return getCloudBrain()?.brainId ?? getBrowserBrainId();
}

export interface HostedWorkspaceInbox {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly unread: number;
  readonly source: NotificationsSource;
}

export function useHostedWorkspaceInbox(): HostedWorkspaceInbox | null {
  const queryClient = useQueryClient();
  const { principal } = useDocumentContext();
  const hosted = useSyncExternalStore(subscribeBrowserBrain, hostedBrainId, hostedBrainId);
  const brainId = principal ? hosted : null;
  const accountId = principal?.id ?? '';
  const source: NotificationsSource = { accountId, connect: connectNotifications };
  const active = brainId !== null;
  const enteredWorkspaceId = brainId === null ? undefined : presentedWorkspaceOf(brainId);
  const workspace = useQuery(
    brainWorkspaceOptions(
      active && enteredWorkspaceId === undefined ? accountId : null,
      brainId ?? '',
    ),
  );
  useNotificationsLive(active ? source : null);
  const inShell = use(AppHeaderHostContext) !== null;
  const workspaceId = enteredWorkspaceId ?? workspace.data ?? null;
  const counted = useQuery(
    unreadCountOptions(active && !inShell && workspaceId !== null ? source : null, workspaceId),
  );
  const unread = counted.data ?? 0;

  const pendingThreads = useRef(new Set<string>());
  const markThreadRead = useEffectEvent(
    (threadId: string | null, via: 'selection' | 'linked-card') => {
      if (threadId === null || brainId === null) return;
      const thread = JSON.stringify([accountId, brainId, threadId]);
      if (via === 'selection') {
        const shellCount =
          inShell && workspaceId !== null
            ? queryClient.getQueryCache().find<UnreadCounts>({
                queryKey: notificationKeys(accountId).unreadCounts(workspaceId),
                type: 'active',
              })?.state
            : undefined;
        const empty = inShell
          ? workspaceHasNoUnread(queryClient, accountId, shellCount)
          : counted.isSuccess && unread === 0;
        if (empty || pendingThreads.current.has(thread)) return;
        pendingThreads.current.add(thread);
      }
      void markNotificationsRead(queryClient, source, { threadId, brainId }).finally(() => {
        if (via === 'selection') pendingThreads.current.delete(thread);
      });
    },
  );
  useEffect(() => {
    if (!active) return;
    const desktop = isDesktopPage();
    const stopOpened = subscribeOpenThread((threadId) => {
      if (!desktop && threadId === getThreadCardFocusRequest({ includeExpired: true })) return;
      markThreadRead(threadId, 'selection');
    });
    if (desktop) return stopOpened;
    const stopShown = subscribeLinkedThreadShown((threadId) =>
      markThreadRead(threadId, 'linked-card'),
    );
    return () => {
      stopShown();
      stopOpened();
    };
  }, [active]);

  if (inShell || brainId === null || workspaceId === null) return null;
  return { brainId, workspaceId, unread, source };
}
