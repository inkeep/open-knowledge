import {
  type ThreadInfo,
  type ThreadTabState,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { useAgentThreadStoppedWaiting, useAgentThreadUnread } from '@/lib/acp/thread-client';
import { timeAgo } from '@/lib/time-display';
import { cn } from '@/lib/utils';

const THREAD_TAB_DOT_CLASSES: Record<ThreadTabState, string> = {
  working: 'bg-info motion-safe:animate-pulse',
  'needs-you': 'bg-warning',
  ready: 'bg-success',
  stopped: 'bg-destructive',
  closed: 'bg-muted-foreground',
};

const STOPPED_WAITING_DOT_CLASS = THREAD_TAB_DOT_CLASSES['needs-you'];

function useThreadTabStatus(info: ThreadInfo): string {
  const { t } = useLingui();
  if (info.archived === true) return t`Not running`;
  switch (info.status) {
    case 'installing':
    case 'spawning':
      return t`Starting`;
    case 'authenticating':
      return t`Signing in`;
    case 'auth_required':
      return t`Needs you to sign in`;
    case 'awaiting_permission':
      return t`Waiting for your approval`;
    case 'running':
      return t`Working`;
    case 'ready':
      return t`Ready`;
    case 'error':
      return t`Something went wrong`;
    case 'exited':
      return t`Stopped`;
    default: {
      const exhaustive: never = info.status;
      return exhaustive;
    }
  }
}

export function ThreadTabPeek({
  info,
  threadId,
  label,
}: {
  info: ThreadInfo;
  threadId: string;
  label: string;
}): ReactNode {
  const { t, i18n } = useLingui();
  const now = useActivityClock();
  const status = useThreadTabStatus(info);
  const unread = useAgentThreadUnread(threadId);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId);
  const lastActivity = timeAgo(info.lastActivityAt, i18n.locale, now) ?? '';
  return (
    <span className="flex max-w-64 flex-col gap-0.5 text-start">
      <span className="break-words font-medium">{label}</span>
      <span>{status}</span>
      {stoppedWaiting ? <span>{t`Stopped waiting for your approval`}</span> : null}
      {unread ? <span>{t`New activity`}</span> : null}
      <span className="opacity-70">{t`Last activity ${lastActivity}`}</span>
    </span>
  );
}

export function ThreadTabScreenReaderStatus({
  info,
  threadId,
}: {
  info: ThreadInfo;
  threadId: string;
}): ReactNode {
  const { t } = useLingui();
  const status = useThreadTabStatus(info);
  const unread = useAgentThreadUnread(threadId);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId);
  if (stoppedWaiting) {
    return unread
      ? t`, ${status}, stopped waiting for your approval, new activity`
      : t`, ${status}, stopped waiting for your approval`;
  }
  return unread ? t`, ${status}, new activity` : t`, ${status}`;
}

export function ThreadTabIcon({
  info,
  threadId,
}: {
  info: ThreadInfo | undefined;
  threadId: string;
}): ReactNode {
  const unread = useAgentThreadUnread(threadId);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId);
  return (
    <span className="relative inline-flex shrink-0">
      <RegisteredAgentIcon
        agentId={info?.agent.id ?? ''}
        iconUrl={info?.agent.iconUrl}
        className="size-3.5"
      />
      {info != null ? (
        <span
          className={cn(
            '-end-0.5 -bottom-0.5 absolute size-1.5 rounded-full ring-1 ring-background',
            stoppedWaiting
              ? STOPPED_WAITING_DOT_CLASS
              : THREAD_TAB_DOT_CLASSES[threadTabState(info)],
            unread &&
              threadTabState(info) === 'ready' && [
                'motion-safe:animate-pulse motion-reduce:outline-1 motion-reduce:outline-offset-1',
                stoppedWaiting ? 'motion-reduce:outline-warning' : 'motion-reduce:outline-success',
              ],
          )}
          data-thread-state={threadTabState(info)}
          data-thread-attention={stoppedWaiting ? 'stopped-waiting' : undefined}
          aria-hidden="true"
        />
      ) : null}
    </span>
  );
}
