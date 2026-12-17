import { isBrainSubjectKind } from '@inkeep/openknowledge-core/notifications-api';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { pushRoute } from '@/lib/app-route';
import { useAccountSessionEnded, useBrainNavigationState } from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { type Notice, type ToastId, toast, toastId } from '@/lib/toast';
import { ActorAvatar } from '@/notifications/InboxRow';
import { NotificationSentence } from '@/notifications/notification-copy';
import { entryRead, markNotificationsRead } from '@/notifications/notification-queries';
import { openSharedFile, switchToBrain } from './brain-switch';
import type { ArrivedEntry } from './new-notifications';
import { openBellPage } from './open-bell-page';
import { shellNotificationsSource, type shellQueries, useSignedInAccount } from './shell-data';
import type { ShellWorkspace } from './shell-lists';
import {
  type ShellBellDestination,
  type ShellOpenBrain,
  shellBellDestination,
} from './shell-notifications';
import { type NotificationArrival, useNotificationArrivals } from './use-notification-arrivals';
import { useShellWorkspace } from './use-shell-location';

const NOTIFICATION_TOAST_MS = 10_000;
const TOAST_ID_PREFIX = 'shell-notification:';
const SUMMARY_TOAST_ID = `${TOAST_ID_PREFIX}summary`;

type ShellQueries = ReturnType<typeof shellQueries>;

interface ShownToast {
  readonly id: ToastId;
  readonly entries: ReadonlyMap<string, ArrivedEntry>;
  readonly count: number;
}

function subjectKey(entry: ArrivedEntry): string {
  return JSON.stringify([entry.brainId, entry.subject.kind, entry.subject.id]);
}

export function ShellNotificationToasts() {
  const account = useSignedInAccount();
  const sessionEnded = useAccountSessionEnded();
  const { accountChanged } = useBrainNavigationState();
  const accountId = sessionEnded || accountChanged ? null : (account.data?.id ?? null);
  const { queries, workspace, openBrain } = useShellWorkspace(accountId);
  if (accountId === null || workspace === undefined || queries === null) return null;
  return (
    <WorkspaceNotificationToasts
      key={workspace.workspaceId}
      accountId={accountId}
      queries={queries}
      workspace={workspace}
      openBrain={openBrain}
    />
  );
}

function WorkspaceNotificationToasts({
  accountId,
  queries,
  workspace,
  openBrain,
}: {
  readonly accountId: string;
  readonly queries: ShellQueries;
  readonly workspace: ShellWorkspace;
  readonly openBrain: ShellOpenBrain | null;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const shown = useRef<ShownToast | null>(null);
  const currentBrain = useRef(openBrain);
  useLayoutEffect(() => {
    currentBrain.current = openBrain;
  }, [openBrain]);

  useEffect(
    () => () => {
      const current = shown.current;
      shown.current = null;
      if (current !== null) toast.clear(current.id);
    },
    [],
  );

  const open = (entry: ArrivedEntry, destination: ShellBellDestination) => {
    shown.current = null;
    if (entry.subject.kind !== 'comment_thread') {
      const read = entryRead(entry);
      if (read !== null)
        void markNotificationsRead(queryClient, shellNotificationsSource(accountId), read);
    }
    if (destination.kind === 'open-project') {
      pushRoute(destination.route);
      return;
    }
    if (destination.kind === 'page') {
      void openBellPage(router, workspace, destination);
      return;
    }
    const refreshBrains = () => {
      void queryClient.invalidateQueries({
        queryKey: queries.brains(workspace.workspaceId).queryKey,
      });
    };
    if (destination.kind === 'shared-file') {
      void openSharedFile(router, {
        ...destination.target,
        name: destination.name,
        focus: 'stay',
      });
      return;
    }
    void switchToBrain(router, {
      workspace: workspace.alias,
      brain: destination.brain.alias,
      name: destination.brain.name,
      refreshBrains,
      focus: 'stay',
      hash: destination.hash,
    });
  };

  const entryPresentation = (
    entry: ArrivedEntry,
    { brains, sharedFiles }: NotificationArrival,
  ): Pick<Notice, 'title' | 'description' | 'leading' | 'actions'> => {
    const brain = brains?.find((candidate) => candidate.brainId === entry.brainId);
    const destination = () =>
      shellBellDestination(entry, {
        workspace,
        brains,
        openBrain: currentBrain.current,
        sharedFiles,
      });
    return {
      title: <NotificationSentence entry={entry} />,
      leading: { avatar: <ActorAvatar entry={entry} /> },
      description:
        brain === undefined ||
        isBrainSubjectKind(entry.subject.kind) ||
        entry.subject.kind === 'document'
          ? undefined
          : renderEntityName(brain.name),
      actions:
        destination() === null
          ? undefined
          : {
              main: {
                kind: 'page',
                label: t`Open`,
                onSelect: () => {
                  const target = destination();
                  if (target !== null) open(entry, target);
                },
              },
            },
    };
  };

  const present = (arrival: NotificationArrival) => {
    const previous = shown.current;
    const merged = new Map(previous?.entries);
    for (const entry of arrival.entries) {
      const key = subjectKey(entry);
      merged.delete(key);
      merged.set(key, entry);
    }
    const count = (previous?.count ?? 0) + arrival.count;
    const summaryId = toastId(SUMMARY_TOAST_ID);
    const summary = arrival.overflowed || merged.size > 1 || previous?.id === summaryId;
    const [only] = summary ? [] : [...merged];
    const id = only === undefined ? summaryId : toastId(`${TOAST_ID_PREFIX}${only[0]}`);
    shown.current = { id, entries: merged, count };
    const forget = () => {
      shown.current = null;
    };
    if (previous !== null && previous.id !== id) toast.clear(previous.id);
    toast.show({
      ...(only === undefined
        ? {
            title: t`${plural(count, { one: '# new notification', other: '# new notifications' })}`,
          }
        : entryPresentation(only[1], arrival)),
      tone: 'info',
      id,
      lifetime: { kind: 'timed', ms: NOTIFICATION_TOAST_MS },
      onDismiss: forget,
      onExpire: forget,
    });
  };

  useNotificationArrivals({
    accountId,
    workspaceId: workspace.workspaceId,
    openBrain: openBrain?.identity ?? null,
    onArrival: present,
  });
  return null;
}
