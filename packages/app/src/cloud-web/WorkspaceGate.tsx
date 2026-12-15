import { Trans, useLingui } from '@lingui/react/macro';
import { useQueries, useQuery } from '@tanstack/react-query';
import { FileQuestionMarkIcon, LockIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { readOnlyDatePassed, rereadDelay } from '@/lib/workspace-access-notice';
import { InvitationInPlaceOfUnavailable } from './InvitationInPlaceOfUnavailable';
import { ShellLoadError } from './ShellLoadError';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { ShellPageLoading } from './ShellPageState';
import { ShellPageError, ShellUnavailablePage } from './ShellUnavailablePage';
import { SwitchAccountActions } from './SwitchAccountActions';
import { noteSeenWorkspace, useSeenWorkspace } from './seen-workspaces';
import { type GuestWorkspace, useGuestWorkspace } from './shared-files';
import { shellQueries } from './shell-data';
import {
  type ListedShellWorkspace,
  listedShellWorkspaces,
  type ShellWorkspace,
} from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { workspaceMembershipRead } from './use-route-workspace';
import {
  assertNeverWorkspaceRelation,
  classifyWorkspaceRelation,
} from './workspace-relation-state';

export function WorkspaceNotAvailablePage({
  arrivalPath,
  workspaceAlias,
}: {
  arrivalPath: string;
  workspaceAlias: string | null;
}) {
  const { t } = useLingui();
  return (
    <InvitationInPlaceOfUnavailable workspaceAlias={workspaceAlias} brainAlias={null}>
      <ShellUnavailablePage
        icon={<FileQuestionMarkIcon aria-hidden="true" />}
        arrivalPath={arrivalPath}
        title={t`This page isn't available`}
        description={<Trans>It may have been deleted, or you may not have access to it.</Trans>}
        workspaceAlias={workspaceAlias}
        actions={<SwitchAccountActions workspaceAlias={workspaceAlias} />}
      />
    </InvitationInPlaceOfUnavailable>
  );
}

function WorkspaceUnavailable({ alias, lostAccess }: { alias: string; lostAccess: boolean }) {
  const { t } = useLingui();
  if (!lostAccess)
    return (
      <WorkspaceNotAvailablePage arrivalPath={workspaceHomePath(alias)} workspaceAlias={alias} />
    );
  return (
    <InvitationInPlaceOfUnavailable workspaceAlias={alias} brainAlias={null}>
      <ShellUnavailablePage
        icon={<LockIcon aria-hidden="true" />}
        arrivalPath={workspaceHomePath(alias)}
        title={t`You no longer have access to this workspace`}
        description={
          <Trans>
            This workspace may have been deleted. If you were removed from it, ask an owner or admin
            to add you again.
          </Trans>
        }
        workspaceAlias={alias}
      />
    </InvitationInPlaceOfUnavailable>
  );
}

export function WorkspaceGate({
  accountId,
  alias,
  loading,
  watchMembership = false,
  guest,
  searched = false,
  children,
}: {
  accountId: string;
  alias: string;
  loading?: ReactNode;
  searched?: boolean;
  watchMembership?: boolean;
  guest?: (workspace: GuestWorkspace) => ReactNode;
  children: (workspace: ShellWorkspace, entry: ListedShellWorkspace['entry']) => ReactNode;
}) {
  const query = useQuery({
    ...shellQueries(accountId).workspaces(),
    refetchInterval: (read) => {
      const shown =
        read.state.data === undefined
          ? undefined
          : listedShellWorkspaces(read.state.data).find(({ shell }) => shell.alias === alias);
      return rereadDelay(shown?.shell.access, read.state) ?? false;
    },
    refetchIntervalInBackground: true,
  });
  useQueries({
    queries: (watchMembership ? [alias] : []).map((watched) =>
      workspaceMembershipRead(shellQueries(accountId), watched),
    ),
  });
  const listedWorkspaces = query.data === undefined ? null : listedShellWorkspaces(query.data);
  const workspaces = listedWorkspaces?.map(({ shell }) => shell) ?? null;
  const listed = listedWorkspaces?.find(({ shell }) => shell.alias === alias) ?? null;
  const [freshReadFor, setFreshReadFor] = useState<string | null>(null);
  const guestAnswer = useGuestWorkspace(accountId, guest === undefined ? null : alias, workspaces);
  const seen = useSeenWorkspace(accountId, alias);
  const needsFreshRead = workspaces !== null && listed === null && freshReadFor !== alias;

  useEffect(() => {
    if (listed !== null) noteSeenWorkspace(accountId, alias);
  }, [listed, accountId, alias]);

  const accessState = listed?.shell.access?.state;
  const readOnlyAt = listed?.shell.access?.readOnlyAt;
  useEffect(() => {
    if (accessState === undefined || readOnlyAt === undefined) return;
    if (readOnlyDatePassed({ state: accessState, readOnlyAt })) void query.refetch();
  }, [accessState, readOnlyAt, query.refetch]);

  const listError = query.isError ? query.error : null;
  useEffect(() => {
    if (listError === null || accessState === undefined || readOnlyAt === undefined) return;
    if (readOnlyDatePassed({ state: accessState, readOnlyAt }))
      console.warn(
        '[workspace-gate] workspace list read failed after the read-only time',
        listError,
      );
  }, [listError, accessState, readOnlyAt]);

  useEffect(() => {
    if (!needsFreshRead) return;
    setFreshReadFor(alias);
    void query.refetch();
  }, [needsFreshRead, alias, query.refetch]);

  const relation = classifyWorkspaceRelation({
    listed,
    list:
      query.isError && !query.isFetching
        ? { kind: 'failed', error: query.error }
        : workspaces === null || needsFreshRead || query.isFetching
          ? { kind: 'reading' }
          : { kind: 'settled' },
    guest: guestAnswer,
    seen,
  });
  if (searched && query.isError && listed === null)
    return <SearchedWorkspaceFailed retry={() => void query.refetch()} />;
  switch (relation.kind) {
    case 'member':
      return children(relation.listed.shell, relation.listed.entry);
    case 'list-failed':
      return <WorkspaceListFailed alias={alias} error={relation.error} retry={query.refetch} />;
    case 'pending':
      return loading ?? <ShellPageLoading />;
    case 'guest':
      return guest === undefined ? null : guest(relation.workspace);
    case 'guest-failed':
      return searched ? (
        <SearchedWorkspaceFailed retry={relation.retry} />
      ) : (
        <ShellPage>
          <ShellPageColumn>
            <ShellLoadError
              message={<Trans>Files shared with you couldn't be loaded.</Trans>}
              onRetry={relation.retry}
            />
          </ShellPageColumn>
        </ShellPage>
      );
    case 'lost-access':
      return searched ? null : <WorkspaceUnavailable alias={alias} lostAccess />;
    case 'not-available':
      return searched ? null : <WorkspaceUnavailable alias={alias} lostAccess={false} />;
    default:
      return assertNeverWorkspaceRelation(relation);
  }
}

function SearchedWorkspaceFailed({ retry }: { readonly retry: () => void }) {
  return (
    <ShellLoadError message={<Trans>This section couldn't be loaded.</Trans>} onRetry={retry} />
  );
}

function WorkspaceListFailed({
  alias,
  error,
  retry,
}: {
  alias: string;
  error: unknown;
  retry: () => unknown;
}) {
  const { t } = useLingui();
  return (
    <ShellPageError
      title={t`Your workspaces couldn't be loaded.`}
      failure={{ read: 'workspaces', error }}
      onRetry={() => void retry()}
      workspaceAlias={alias}
    />
  );
}
