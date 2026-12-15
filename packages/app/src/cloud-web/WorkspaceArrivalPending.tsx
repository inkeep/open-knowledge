import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { ClockIcon, CloudOffIcon } from 'lucide-react';
import { type ReactElement, useEffect, useReducer } from 'react';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { warnPublicApiFailure } from '@/lib/public-api-failure';
import { type ArrivalReason, workspaceArrivalPath } from '@/lib/workspace-arrival';
import {
  type ArrivalView,
  arrivalDeadlineRunning,
  deriveArrivalExit,
  deriveArrivalView,
  INITIAL_ARRIVAL_WAIT,
  transitionArrivalWait,
} from './arrival-access-state';
import { ShellUnavailablePage } from './ShellUnavailablePage';
import { shellQueries } from './shell-data';
import { workspaceListGuidance } from './workspace-list-guidance';

const ACCESS_POLL_MS = 2_000;
const ACCESS_WAIT_MS = 30_000;

function arrivalDescriptions(): Record<ArrivalReason, Record<ArrivalView['kind'], ReactElement>> {
  return {
    created: {
      waiting: (
        <Trans>Your workspace was created. This page will open when your access is ready.</Trans>
      ),
      slow: <Trans>Your workspace was created. Try checking again, or return later.</Trans>,
      'read-failed': (
        <Trans>
          Your workspace was created, but your workspace list couldn't be loaded. Try again.
        </Trans>
      ),
    },
    joined: {
      waiting: (
        <Trans>You joined the workspace. This page will open when your access is ready.</Trans>
      ),
      slow: <Trans>You joined the workspace. Try checking again, or return later.</Trans>,
      'read-failed': (
        <Trans>
          You joined the workspace, but your workspace list couldn't be loaded. Try again.
        </Trans>
      ),
    },
    invited: {
      waiting: (
        <Trans>Your invitation was accepted. This page will open when your access is ready.</Trans>
      ),
      slow: <Trans>Your invitation was accepted. Try checking again, or return later.</Trans>,
      'read-failed': (
        <Trans>
          Your invitation was accepted, but your workspace list couldn't be loaded. Try again.
        </Trans>
      ),
    },
  };
}

export function WorkspaceArrivalPending({
  accountId,
  workspaceId,
  reason,
}: {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly reason: ArrivalReason;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const sessionEnded = useAccountSessionEnded();
  const [wait, dispatch] = useReducer(transitionArrivalWait, INITIAL_ARRIVAL_WAIT);
  const deadlineRunning = arrivalDeadlineRunning(wait);
  const workspaces = useQuery({
    ...shellQueries(accountId).workspaces(),
    enabled: (query) => deadlineRunning && !sessionEnded && query.state.status !== 'error',
    refetchInterval: ACCESS_POLL_MS,
  });
  const view = deriveArrivalView(wait, workspaces.isError);
  const reasonDescription = arrivalDescriptions()[reason][view.kind];
  const guidance = workspaceListGuidance(workspaces.error);
  const exit = deriveArrivalExit({
    listed: workspaces.data?.items.some((workspace) => workspace.id === workspaceId) === true,
    sessionEnded,
  });

  useEffect(() => {
    if (!deadlineRunning) return;
    const timeout = setTimeout(() => dispatch({ kind: 'deadline-passed' }), ACCESS_WAIT_MS);
    return () => clearTimeout(timeout);
  }, [deadlineRunning]);

  useEffect(() => {
    if (exit.kind !== 'staying') void router.invalidate();
  }, [exit.kind, router]);

  useEffect(() => {
    if (workspaces.error === null) return;
    warnPublicApiFailure('workspace-arrival-read-failed', workspaces.error, {
      read: 'workspaces',
    });
  }, [workspaces.error]);

  const titles: Record<ArrivalView['kind'], string> = {
    waiting: t`Your workspace access is being applied`,
    slow: t`Your workspace access isn't ready yet`,
    'read-failed': t`Your workspaces couldn't be loaded.`,
  };

  return (
    <ShellUnavailablePage
      icon={
        view.kind === 'read-failed' ? (
          <CloudOffIcon aria-hidden="true" />
        ) : (
          <ClockIcon aria-hidden="true" />
        )
      }
      arrivalPath={workspaceArrivalPath(workspaceId, reason)}
      title={titles[view.kind]}
      description={
        guidance === undefined ? (
          reasonDescription
        ) : (
          <>
            <p>{reasonDescription}</p>
            <p>{guidance}</p>
          </>
        )
      }
      workspaceAlias={null}
      homeFallback="account"
      announcement="status"
      reportable={view.kind === 'read-failed'}
      retryPending={view.retry === 'pending'}
      onRetry={
        view.retry === 'hidden'
          ? undefined
          : async () => {
              dispatch({ kind: 'retry-started' });
              await workspaces.refetch();
              dispatch({ kind: 'retry-settled' });
            }
      }
    />
  );
}
