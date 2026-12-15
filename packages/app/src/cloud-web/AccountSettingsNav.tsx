import { Trans } from '@lingui/react/macro';
import { SidebarHeader, SidebarMenuSkeleton } from '@/components/ui/base-sidebar';
import { useAccountReturn } from './account-return';
import { ShellSettingsNav } from './ShellSettingsNav';
import type { ShellWorkspace } from './shell-lists';
import { shellBrainPath } from './shell-paths';
import { useLandingWorkspace } from './use-landing-workspace';

export function AccountSettingsNav({
  accountId,
  workspaces,
  workspacesFailed,
}: {
  accountId: string;
  workspaces: readonly ShellWorkspace[] | null;
  workspacesFailed: boolean;
}) {
  const origin = useAccountReturn();
  if (origin !== null)
    return (
      <ShellSettingsNav
        view="workspace"
        workspaceAlias={origin.workspace}
        returnPath={
          origin.project === undefined ? null : shellBrainPath(origin.workspace, origin.project)
        }
      />
    );
  return (
    <AccountLandingSettingsNav
      accountId={accountId}
      workspaces={workspaces}
      workspacesFailed={workspacesFailed}
    />
  );
}

function AccountLandingSettingsNav({
  accountId,
  workspaces,
  workspacesFailed,
}: {
  accountId: string;
  workspaces: readonly ShellWorkspace[] | null;
  workspacesFailed: boolean;
}) {
  const landing = useLandingWorkspace(accountId, workspaces ?? [], workspaces !== null);
  if (!workspacesFailed && (workspaces === null || landing.data === undefined))
    return (
      <SidebarHeader>
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SidebarMenuSkeleton showIcon className="h-9" />
      </SidebarHeader>
    );
  return landing.data === undefined || landing.data === null ? (
    <ShellSettingsNav view="account" workspaceAlias={null} returnPath={null} />
  ) : (
    <ShellSettingsNav view="workspace" workspaceAlias={landing.data.alias} returnPath={null} />
  );
}
