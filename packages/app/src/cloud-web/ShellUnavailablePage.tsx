import { Trans, useLingui } from '@lingui/react/macro';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { Link, useRouteContext } from '@tanstack/react-router';
import { CloudOffIcon } from 'lucide-react';
import { type ReactNode, useEffect, useEffectEvent } from 'react';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { warnPublicApiFailure } from '@/lib/public-api-failure';
import { useReportBug } from '@/lib/report-bug';
import { cn } from '@/lib/utils';
import { isPlainActivation, requestArrivalFocus } from './brain-switch';
import {
  deriveAccountFact,
  deriveHomeDestination,
  deriveWorkspacesFact,
  type HomeDestination,
  UNREAD,
} from './doorway-state';
import { ShellFrameless } from './ShellFrameless';
import { ShellPageState } from './ShellPageState';
import { useGuestWorkspace } from './shared-files';
import {
  shellQueries,
  signedInSessionQueryOptions,
  skippedAccountQuery,
  useQueryOnline,
} from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { useLandingWorkspaceAnswer } from './use-landing-workspace';
import { usePresentedRoute } from './use-shell-location';
import { workspaceListGuidance } from './workspace-list-guidance';

const HOME_LINK_CLASS = cn(buttonVariants({ variant: 'outline-mono' }));
const CLOUD_HOME_LINK_CLASS = cn(
  HOME_LINK_CLASS,
  'forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid',
);

function useHomeDestination(workspaceAlias: string | null): HomeDestination {
  const ended = useAccountSessionEnded();
  const account = useQuery({
    ...signedInSessionQueryOptions(),
    enabled: !ended,
    retryOnMount: false,
  });
  const accountId =
    account.data?.status === 'signed-in' ? account.data.account.accountId : undefined;
  const listed = useQuery({
    ...(accountId === undefined ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: accountId !== undefined,
    retryOnMount: false,
    refetchOnMount: (query) => query.state.status !== 'error',
  });
  const workspaces =
    accountId === undefined || listed.data === undefined ? undefined : shellWorkspaces(listed.data);
  const named = workspaces?.find((workspace) => workspace.alias === workspaceAlias);
  const guestAnswer = useGuestWorkspace(
    accountId ?? null,
    workspaceAlias,
    named === undefined ? (workspaces ?? null) : null,
  );
  const landing = useLandingWorkspaceAnswer(
    accountId ?? null,
    workspaces ?? [],
    workspaces !== undefined && named === undefined,
  );
  return deriveHomeDestination(
    {
      workspaceAlias,
      guestAlias: guestAnswer.kind === 'guest' ? guestAnswer.workspace.alias : null,
    },
    {
      account: deriveAccountFact(accountId, ended, account.error),
      workspaces: deriveWorkspacesFact(workspaces, listed.error),
      landingWorkspace: landing.data ?? UNREAD,
      landingBrains: UNREAD,
    },
  );
}

export function GoToHome({
  workspaceAlias,
  homeFallback,
}: {
  workspaceAlias: string | null;
  homeFallback: 'setup' | 'account';
}) {
  const destination = useHomeDestination(workspaceAlias);
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const throughTheDoorway = (
    <Link to="/" className={CLOUD_HOME_LINK_CLASS}>
      <Trans>Go to Home</Trans>
    </Link>
  );
  const thisComputerHome = (
    <Link to="/this-device/" activeOptions={{ exact: true }} className={HOME_LINK_CLASS}>
      <Trans>Go to Home</Trans>
    </Link>
  );
  if (destination.kind === 'setup' && homeFallback === 'account')
    return (
      <Link to="/~/account" className={HOME_LINK_CLASS}>
        <Trans>Go to account</Trans>
      </Link>
    );
  if (destination.kind === 'setup')
    return (
      <Link to="/setup" className={HOME_LINK_CLASS}>
        <Trans>Set up a workspace</Trans>
      </Link>
    );
  if (destination.kind === 'doorway') return desktopWindow ? thisComputerHome : throughTheDoorway;
  const { alias } = destination;
  return (
    <Link
      to="/$workspace"
      params={{ workspace: alias }}
      activeOptions={{ exact: true }}
      className={CLOUD_HOME_LINK_CLASS}
      onClick={(event) => {
        if (isPlainActivation(event)) requestArrivalFocus(workspaceHomePath(alias));
      }}
    >
      <Trans>Go to Home</Trans>
    </Link>
  );
}

function ReportProblem() {
  const bugReport = useReportBug();
  if (!bugReport.available) return null;
  return (
    <Button variant="ghost-mono" onClick={() => bugReport.start({ launcherBorne: false })}>
      <Trans>Report a problem</Trans>
    </Button>
  );
}

function PageActions({
  onRetry,
  onReconnect,
  workspaceAlias,
  reportable,
  needsConnection,
  retryPending,
  homeFallback,
}: {
  onRetry: (() => void) | undefined;
  onReconnect: (() => void) | undefined;
  workspaceAlias: string | null;
  reportable: boolean;
  needsConnection: boolean;
  retryPending: boolean;
  homeFallback: 'setup' | 'account';
}) {
  const { t } = useLingui();
  const online = useQueryOnline();
  const reconnected = useEffectEvent(() => {
    if (onRetry !== undefined) onReconnect?.();
  });
  useEffect(
    () =>
      onlineManager.subscribe((isOnline) => {
        if (isOnline) reconnected();
      }),
    [],
  );
  const offline = onRetry !== undefined && needsConnection && !online;
  return (
    <>
      {offline ? <p>{t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)}</p> : null}
      <div className="flex flex-wrap justify-center gap-2">
        {onRetry !== undefined && (
          <Button
            onClick={() => {
              if (!retryPending) onRetry();
            }}
            // oxlint-disable-next-line shadcn/no-restyle -- Retry stays focusable while it runs, so it dims through aria-disabled. Button has no aria-disabled style yet.
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-disabled:active:translate-y-0"
            aria-disabled={retryPending || undefined}
            aria-busy={retryPending}
          >
            {retryPending ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
          </Button>
        )}
        <GoToHome workspaceAlias={workspaceAlias} homeFallback={homeFallback} />
        {onRetry !== undefined && reportable && !offline && <ReportProblem />}
      </div>
    </>
  );
}

export function ShellUnavailablePage({
  icon,
  arrivalPath,
  title,
  description,
  workspaceAlias,
  onRetry,
  onReconnect,
  reportable = true,
  needsConnection = true,
  retryPending = false,
  homeFallback = 'setup',
  announcement,
  actions,
}: {
  icon: ReactNode;
  arrivalPath: string | null;
  title: ReactNode;
  description?: ReactNode;
  workspaceAlias: string | null;
  onRetry?: () => void;
  onReconnect?: () => void;
  reportable?: boolean;
  needsConnection?: boolean;
  retryPending?: boolean;
  homeFallback?: 'setup' | 'account';
  announcement?: 'alert' | 'status';
  actions?: ReactNode;
}) {
  const { pagePath } = usePresentedRoute();
  const page = (
    <ShellPageState
      icon={icon}
      arrivalPath={arrivalPath}
      title={title}
      description={description}
      announcement={announcement ?? (onRetry === undefined ? undefined : 'alert')}
      unopened
    >
      {actions ?? (
        <PageActions
          onRetry={onRetry}
          onReconnect={onReconnect}
          workspaceAlias={workspaceAlias}
          reportable={reportable}
          needsConnection={needsConnection}
          retryPending={retryPending}
          homeFallback={homeFallback}
        />
      )}
    </ShellPageState>
  );
  return pagePath === null ? <ShellFrameless>{page}</ShellFrameless> : page;
}

export interface ShellReadFailure {
  readonly read: 'account' | 'workspaces' | 'brains';
  readonly error: unknown;
}

export function ShellPageError({
  title,
  failure,
  onRetry,
  onReconnect,
  workspaceAlias = null,
}: {
  title: ReactNode;
  failure: ShellReadFailure;
  onRetry: () => void;
  onReconnect?: () => void;
  workspaceAlias?: string | null;
}) {
  useEffect(() => {
    warnPublicApiFailure('shell-read-failed', failure.error, { read: failure.read });
  }, [failure.read, failure.error]);
  return (
    <ShellUnavailablePage
      icon={<CloudOffIcon aria-hidden="true" />}
      arrivalPath={null}
      title={title}
      description={failure.read === 'workspaces' ? workspaceListGuidance(failure.error) : undefined}
      workspaceAlias={workspaceAlias}
      onRetry={onRetry}
      onReconnect={onReconnect}
    />
  );
}
