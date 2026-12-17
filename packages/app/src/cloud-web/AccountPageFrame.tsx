import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { SettingsSearchWaiting, useSettingsSearching } from '@/settings/search/settings-search';
import { ACCOUNT_PAGE_PATH, useAccountReturn } from './account-return';
import { SettingsPageHeading } from './SettingsPageHeading';
import { WorkspaceSettingsSearch } from './SettingsPages';
import { SettingsSearchResultsPage } from './SettingsSearch';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { ShellSignedOutPage } from './ShellPageState';
import { type AccountSettingsSection, accountPageAvailability } from './settings-sections';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { useAccountPageHost } from './use-account-settings-pages';
import { useLandingWorkspace } from './use-landing-workspace';

function useAccountSettingsWorkspace(signedIn: boolean): string | null | undefined {
  const origin = useAccountReturn();
  const account = useSignedInAccount();
  const accountId = signedIn ? (account.data?.id ?? null) : null;
  const looksUp = accountId !== null && origin === null;
  const listed = useQuery({
    ...(accountId === null ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: looksUp,
  });
  const workspaces = listed.data === undefined ? null : shellWorkspaces(listed.data);
  const landing = useLandingWorkspace(accountId, workspaces ?? [], looksUp && workspaces !== null);
  if (origin !== null) return origin.workspace;
  if (!signedIn || account.isError || listed.isError) return null;
  if (accountId === null || workspaces === null || landing.data === undefined) return undefined;
  return landing.data?.alias ?? null;
}

function AccountRouteSearch({ signedIn }: { readonly signedIn: boolean }) {
  const alias = useAccountSettingsWorkspace(signedIn);
  if (alias === undefined)
    return (
      <SettingsSearchResultsPage>
        <SettingsSearchWaiting />
      </SettingsSearchResultsPage>
    );
  return <WorkspaceSettingsSearch alias={alias} />;
}

export function AccountPageFrame({
  section,
  children,
}: {
  readonly section: AccountSettingsSection;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  const title = t(section.label);
  const ended = useAccountSessionEnded();
  const host = useAccountPageHost();
  const searching = useSettingsSearching();
  const availability = accountPageAvailability(section, host);
  if (availability === 'unavailable') return <Navigate to={ACCOUNT_PAGE_PATH} replace />;
  if (availability === 'requires-account') return <Navigate to="/" replace />;
  if (ended && !host.capabilities.desktopWindow)
    return (
      <ShellSignedOutPage>
        <SettingsPageHeading arrivalPath={section.home.path}>{title}</SettingsPageHeading>
      </ShellSignedOutPage>
    );
  if (searching) return <AccountRouteSearch signedIn={host.signedIn} />;
  return (
    <ShellPage className="overflow-y-auto">
      <ShellPageColumn className="gap-6">
        <SettingsPageHeading arrivalPath={section.home.path}>{title}</SettingsPageHeading>
        <SettingsSectionStack>{children}</SettingsSectionStack>
      </ShellPageColumn>
    </ShellPage>
  );
}
