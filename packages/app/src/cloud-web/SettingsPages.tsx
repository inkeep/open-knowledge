import { workspaceSettingsPathById } from '@inkeep/openknowledge-core/notifications-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate, useRouter } from '@tanstack/react-router';
import {
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { MembershipPendingNotice } from '@/components/MembershipPendingNotice';
import { currentRoute, pushRouteClosingSettings } from '@/lib/app-route';
import {
  brainCapabilities,
  isDesktopPage,
  useBrowserBrainId,
  useBrowserBrainName,
} from '@/lib/brain-capabilities';
import { subscribeShownBrain } from '@/lib/brain-scope';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { brainSettingsHref } from '@/lib/brain-settings-address';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import {
  allowsStoppingDocumentShares,
  deriveMembersScreen,
  isBrainTransferTarget,
} from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { KnownWorkspace as WorkspaceEntry } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { settingsPageOpener } from '@/lib/data/settings-write-notice';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { SettingsNavButton } from '@/settings/kit/settings-nav-button';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import {
  SettingsSearchPage,
  SettingsSearchWaiting,
  useSettingsSearching,
} from '@/settings/search/settings-search';
import { BrainFolderSyncSection } from '@/settings/sections/BrainFolderSyncSection';
import {
  BrainGeneralSection,
  type SettingsSectionProblem,
} from '@/settings/sections/BrainGeneralSection';
import { BrainPeopleSection } from '@/settings/sections/BrainPeopleSection';
import { BrainPreferencesSection } from '@/settings/sections/BrainPreferencesSection';
import { BrainPublishedPagesSection } from '@/settings/sections/BrainPublishedPagesSection';
import { BrainSharedFilesSection } from '@/settings/sections/BrainSharedFilesSection';
import { BrainStorageSection } from '@/settings/sections/BrainStorageSection';
import { BrainTrashSection } from '@/settings/sections/BrainTrashSection';
import type { BillingArrival } from '@/settings/sections/billing-view';
import { PersonalWorkspaceMembersSection } from '@/settings/sections/PersonalWorkspaceMembersSection';
import { WorkspaceBillingSection } from '@/settings/sections/WorkspaceBillingSection';
import { WorkspaceGeneralSection } from '@/settings/sections/WorkspaceGeneralSection';
import {
  WorkspaceMemberDirectorySection,
  WorkspaceMembersSection,
} from '@/settings/sections/WorkspaceMembersSection';
import { AccountPageContent } from './account-page-content';
import {
  type AccountReturn,
  accountReturnFrom,
  accountReturnState,
  useAccountReturn,
} from './account-return';
import { BillingStorageUsage } from './BillingStorageUsage';
import { BrainSettingsDialog } from './BrainSettingsDialog';
import { BrainSettingsLink } from './BrainSettingsLink';
import { openListedBrainSettings } from './brain-people-link';
import { brainScreenPlaceholder } from './brain-screen-sections';
import {
  closeBrainSettings,
  dismissBrainSettings,
  openBrainSettingsSection,
  replaceBrainSettingsSection,
  useBrainSettingsSectionHref,
  useRequestedBrainSettings,
} from './brain-settings-navigation';
import { isPlainActivation, requestArrivalFocus, switchToBrain } from './brain-switch';
import { landAfterLeaving } from './land-after-leaving';
import { SettingsNoAccess } from './SettingsNoAccess';
import { SettingsPageHeading } from './SettingsPageHeading';
import { SettingsSearchResultsPage } from './SettingsSearch';
import { SettingsStorage } from './SettingsStorage';
import { ShellLoadError } from './ShellLoadError';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { ShellPageError } from './ShellUnavailablePage';
import { useSettingsLayerLabel } from './settings-layer-label';
import {
  BRAIN_PEOPLE_SECTION,
  type BrainScreenSectionId,
  canReadSettingsSection,
  findSettingsSection,
  hostOffersSettingsSection,
  memberSettingsAccess,
  SETTINGS_FOLDER_SYNC_SECTION,
  SETTINGS_GENERAL_SECTION,
  SETTINGS_MEMBERS_SECTION,
  SETTINGS_PEOPLE_SECTION,
  SETTINGS_STORAGE_SECTION,
  type SettingsReaderAccess,
  type SettingsSection,
  settingsGroups,
  settingsSectionAccess,
  WORKSPACE_BILLING_SECTION,
  workspaceSettingsLanding,
} from './settings-sections';
import { shellQueries, shellSettingsWriteHost, useSignedInAccount } from './shell-data';
import type { ShellBrain, ShellWorkspace } from './shell-lists';
import { shellBrainPath, workspaceHomePath, workspaceSettingsPath } from './shell-paths';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { useBillingConfigured } from './use-billing-configured';
import { useBrainThroughRemoval } from './use-brain-through-removal';
import { useRouteWorkspace } from './use-route-workspace';
import { WorkspaceGate } from './WorkspaceGate';
import { WorkspaceSettingsSkeleton } from './WorkspaceSettingsSkeleton';
import { WorkspaceSignedOutPage } from './WorkspaceSignedOutPage';

export function SettingsPage({
  arrivalPath,
  shownName,
  breadcrumb,
  section,
  children,
}: {
  arrivalPath: string;
  shownName?: string;
  breadcrumb?: ReactNode;
  section: SettingsSection;
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <ShellPage className="overflow-y-auto">
      {breadcrumb === undefined ? null : (
        <div className="flex h-8 shrink-0 items-center px-4 max-sm:mt-1 sm:absolute sm:start-2 sm:top-2 sm:px-2">
          {breadcrumb}
        </div>
      )}
      <ShellPageColumn className={breadcrumb === undefined ? 'gap-6' : 'gap-6 max-sm:pt-2'}>
        <SettingsPageHeading arrivalPath={arrivalPath} shownName={shownName}>
          {t(section.label)}
        </SettingsPageHeading>
        <SettingsSectionStack>{children}</SettingsSectionStack>
      </ShellPageColumn>
    </ShellPage>
  );
}

function SectionWaitsForSetup() {
  return (
    <p role="status" className="text-muted-foreground text-sm">
      {brainSetupUnavailableCopy()}
    </p>
  );
}

export function SectionUnavailable({ retry }: SettingsSectionProblem) {
  const { t } = useLingui();
  return <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={retry} />;
}

interface BrainScreenHost {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly workspaceStorageLink: ReactNode;
  readonly fileLink: (hash: string) => ReactElement;
  readonly peopleLink: ReactElement;
  readonly workspace: ShellWorkspace;
  readonly toGeneral: () => ReactNode;
  readonly toWorkspace: () => void;
  readonly toBrain: (target: { readonly workspace: string; readonly brain: string }) => void;
  readonly settingUp: boolean;
  readonly peopleReadable: boolean;
}

const BRAIN_SCREEN_SECTIONS = {
  [SETTINGS_GENERAL_SECTION]: (screen) => (
    <BrainGeneralSection
      host={screen.host}
      scope={screen.scope}
      location={screen.location}
      open={screen.open}
      unavailable={screen.unavailable}
      workspaceName={screen.workspace.name}
      workspaceAlias={screen.workspace.alias}
      deleted={screen.toWorkspace}
      moved={screen.toBrain}
      peopleLink={screen.workspace.kind === 'team' ? screen.peopleLink : null}
      settingUp={screen.settingUp}
    />
  ),
  [SETTINGS_STORAGE_SECTION]: (screen) => (
    <BrainStorageSection
      host={screen.host}
      scope={screen.scope}
      workspaceName={screen.workspace.name}
      workspaceStorageLink={screen.workspaceStorageLink}
      fileLink={screen.fileLink}
      unavailable={screen.unavailable}
    />
  ),
  [SETTINGS_PEOPLE_SECTION]: (screen) =>
    !screen.peopleReadable || screen.workspace.kind === undefined ? (
      screen.toGeneral()
    ) : screen.workspace.kind === 'personal' ? (
      <BrainSharedFilesSection
        host={screen.host}
        scope={screen.scope}
        workspace={{ kind: 'personal' }}
        fileLink={screen.fileLink}
      />
    ) : (
      <BrainPeopleSection
        host={screen.host}
        scope={screen.scope}
        workspaceName={screen.workspace.name}
        unavailable={screen.unavailable}
        lostAccess={screen.toWorkspace}
        fileLink={screen.fileLink}
      />
    ),
  published: (screen) => (
    <BrainPublishedPagesSection
      host={screen.host}
      scope={screen.scope}
      unavailable={screen.unavailable}
    />
  ),
  preferences: (screen) => (
    <BrainPreferencesSection
      location={screen.location}
      open={screen.open}
      unavailable={screen.unavailable}
    />
  ),
  trash: (screen) => <BrainTrashSection unavailable={screen.unavailable} />,
  [SETTINGS_FOLDER_SYNC_SECTION]: (screen) => (
    <BrainFolderSyncSection brainName={screen.location} />
  ),
} as const satisfies Readonly<Record<BrainScreenSectionId, (screen: BrainScreenHost) => ReactNode>>;

export type { BRAIN_SCREEN_SECTIONS };

function BrainGeneralRedirect() {
  const router = useRouter();
  useLayoutEffect(() => {
    void replaceBrainSettingsSection(router, SETTINGS_GENERAL_SECTION);
  }, [router]);
  return null;
}

export function brainReaderAccess(
  workspace: ShellWorkspace,
  entry: ShellBrain,
): SettingsReaderAccess {
  return {
    ...memberSettingsAccess(workspace),
    brainShares: allowsStoppingDocumentShares(entry.capabilities),
  };
}

export function brainSearchSections(access: SettingsReaderAccess, settingUp: boolean) {
  return settingsGroups('project', access, brainCapabilities())
    .flatMap((group) => group.sections)
    .filter(isBrainScreenSection)
    .filter((section) => !settingUp || section.id === SETTINGS_GENERAL_SECTION);
}

export function workspaceSearchSections(
  workspace: ShellWorkspace,
  billingConfigured: boolean | undefined,
) {
  return settingsGroups(
    'workspace',
    memberSettingsAccess(workspace, billingConfigured),
    brainCapabilities(),
  )
    .filter((group) => group.layer === 'workspace')
    .flatMap((group) => group.sections)
    .filter((section) => section.home.kind === 'screen');
}

export function useSettingsBrain(workspace: string, brain: string) {
  const listed = useRouteWorkspace(workspace);
  const account = useSignedInAccount();
  const followed = useFollowedBrain(listed.brains, brain);
  const entry = useBrainThroughRemoval(account.data?.id, listed.workspace, followed.entry);
  const configName = useBrowserBrainName();
  return {
    workspace: listed.workspace,
    entry,
    movedTo: followed.movedTo,
    brainName: entry?.name ?? configName ?? brain,
  };
}

function useFollowedBrain(
  brains: readonly ShellBrain[] | null,
  alias: string,
): { readonly entry: ShellBrain | undefined; readonly movedTo: string | null } {
  const openBrainId = useBrowserBrainId();
  const entry = brains?.find((candidate) => candidate.alias === alias);
  if (entry !== undefined || openBrainId === null) return { entry, movedTo: null };
  const moved = brains?.find((candidate) => candidate.brainId === openBrainId);
  return { entry: moved, movedTo: moved?.alias ?? null };
}

interface BrainScreenInputs {
  workspace: string;
  brain: string;
  entry: ShellBrain | undefined;
  brainName: string;
  sectionId: BrainScreenSectionId;
}

type BrainScreenState =
  | {
      readonly kind: 'ready';
      readonly screen: BrainScreenHost;
      readonly access: SettingsReaderAccess;
    }
  | { readonly kind: 'loading'; readonly placeholder: ReactNode }
  | { readonly kind: 'problem'; readonly problem: ReactNode };

function useBrainScreen({
  workspace,
  brain,
  entry,
  brainName,
  sectionId,
}: BrainScreenInputs): BrainScreenState {
  const { t } = useLingui();
  const router = useRouter();
  const account = useSignedInAccount();
  const listed = useRouteWorkspace(workspace);
  const settingUp = usePresentedPendingBrain() !== null || entry?.availability === 'setting-up';
  const Placeholder = brainScreenPlaceholder(sectionId, listed.workspace?.kind);
  if (settingUp && (sectionId !== SETTINGS_GENERAL_SECTION || entry === undefined))
    return { kind: 'problem', problem: <SectionWaitsForSetup /> };
  if (account.isError && account.data === undefined)
    return {
      kind: 'problem',
      problem: <SectionUnavailable retry={() => void account.refetch()} />,
    };
  if (listed.retryFailedList !== null) {
    const retryFailedList = listed.retryFailedList;
    return {
      kind: 'problem',
      problem: (
        <SectionUnavailable
          retry={() => {
            triggerOrArrivalHeading(null)?.focus({ preventScroll: true });
            retryFailedList();
          }}
        />
      ),
    };
  }
  if (listed.brains !== null && entry === undefined)
    return { kind: 'problem', problem: <SectionUnavailable retry={listed.refetchBrains} /> };
  if (account.data === undefined || listed.workspace === null || entry === undefined)
    return { kind: 'loading', placeholder: <Placeholder /> };
  const access = brainReaderAccess(listed.workspace, entry);
  const listedWorkspace = listed.workspace;
  const { id: userId } = account.data;
  return {
    kind: 'ready',
    access,
    screen: {
      host: shellSettingsWriteHost(account.data.id),
      scope: {
        layer: 'project',
        accountId: account.data.id,
        workspaceId: listed.workspace.workspaceId,
        brainId: entry.brainId,
        brainPath: shellBrainPath(workspace, brain),
      },
      location: brainName,
      open: settingsPageOpener(
        () =>
          void openListedBrainSettings(router, userId, listedWorkspace, entry.brainId, sectionId),
      ),
      unavailable: (problem) => <SectionUnavailable {...problem} />,
      workspace: listed.workspace,
      workspaceStorageLink: (
        <SettingsNavButton
          render={
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace, _splat: SETTINGS_STORAGE_SECTION }}
              aria-label={t`View storage`}
            />
          }
        >
          <Trans context="link to a page">View</Trans>
        </SettingsNavButton>
      ),
      fileLink: (hash) => (
        <Link
          to="/$workspace/$brain/"
          params={{ workspace, brain }}
          hash={hash.replace(/^#/, '')}
          activeOptions={{ exact: true }}
          onClick={(event) => {
            if (!isPlainActivation(event) || event.currentTarget.target === '_blank') return;
            event.preventDefault();
            showFileBehindSettings(router, hash.startsWith('#') ? hash : `#${hash}`);
          }}
        />
      ),
      peopleLink: <BrainSettingsLink section={SETTINGS_PEOPLE_SECTION} />,
      toGeneral: () => <BrainGeneralRedirect />,
      toWorkspace: () => {
        requestArrivalFocus(workspaceHomePath(workspace));
        void router.navigate({ to: '/$workspace', params: { workspace }, replace: true });
      },
      toBrain: (target) =>
        void switchToBrain(router, {
          ...target,
          name: entry.name,
          refreshBrains: listed.refetchBrains,
          focus: 'heading',
        }),
      settingUp,
      peopleReadable: canReadSettingsSection(BRAIN_PEOPLE_SECTION, access, brainCapabilities()),
    },
  };
}

function showFileBehindSettings(router: ReturnType<typeof useRouter>, route: string): void {
  if (route === currentRoute()) void dismissBrainSettings(router);
  else pushRouteClosingSettings(route);
}

function isBrainScreenSection(
  section: SettingsSection,
): section is SettingsSection & { readonly id: BrainScreenSectionId } {
  return Object.hasOwn(BRAIN_SCREEN_SECTIONS, section.id);
}

function BrainSettingsSearch(inputs: Omit<BrainScreenInputs, 'sectionId'>) {
  const { t } = useLingui();
  const router = useRouter();
  const layerLabel = useSettingsLayerLabel();
  const state = useBrainScreen({ ...inputs, sectionId: SETTINGS_GENERAL_SECTION });
  if (state.kind === 'loading') return <SettingsSearchWaiting />;
  if (state.kind === 'problem') return state.problem;
  const { screen } = state;
  const sections = brainSearchSections(state.access, screen.settingUp);
  return sections.map((section) => {
    const open = settingsPageOpener(
      () =>
        void openListedBrainSettings(
          router,
          screen.scope.accountId,
          screen.workspace,
          screen.scope.brainId,
          section.id,
        ),
    );
    return (
      <SettingsSearchPage
        key={section.id}
        section={section}
        meta={{
          level: layerLabel(section.layer),
          label: t(section.label),
          open,
          link: <BrainSettingsLink section={section.id} />,
        }}
      >
        {BRAIN_SCREEN_SECTIONS[section.id]({ ...screen, open })}
      </SettingsSearchPage>
    );
  });
}

interface BillingArrivalRoute {
  readonly billingArrival: BillingArrival | null;
  readonly clearBillingArrival: () => void;
}

function WorkspaceScreenSection({
  accountId,
  workspace,
  entry,
  section,
  billingArrival,
  clearBillingArrival,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  entry: WorkspaceEntry;
  section: SettingsSection;
} & BillingArrivalRoute) {
  return (
    <SettingsPage
      arrivalPath={workspaceSettingsPath(workspace.alias, section.id)}
      section={section}
    >
      <WorkspaceScreenContent
        accountId={accountId}
        workspace={workspace}
        entry={entry}
        section={section}
        billingArrival={billingArrival}
        clearBillingArrival={clearBillingArrival}
      />
    </SettingsPage>
  );
}

function WorkspaceScreenContent({
  accountId,
  workspace,
  entry,
  section,
  billingArrival,
  clearBillingArrival,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  entry: WorkspaceEntry;
  section: SettingsSection;
} & BillingArrivalRoute) {
  return section.id === SETTINGS_MEMBERS_SECTION ? (
    <WorkspaceMembersScreen accountId={accountId} workspace={workspace} entry={entry} />
  ) : section.id === WORKSPACE_BILLING_SECTION.id ? (
    <WorkspaceBillingScreen
      accountId={accountId}
      workspace={workspace}
      billingArrival={billingArrival}
      clearBillingArrival={clearBillingArrival}
    />
  ) : section.id === SETTINGS_STORAGE_SECTION ? (
    <SettingsStorage accountId={accountId} workspace={workspace} />
  ) : (
    <WorkspaceGeneralScreen accountId={accountId} workspace={workspace} section={section} />
  );
}

function AccountSearchPages({ origin }: { readonly origin: AccountReturn | null }) {
  const { t } = useLingui();
  const router = useRouter();
  const layerLabel = useSettingsLayerLabel();
  const pages = useAccountSettingsPages();
  return pages.map((page) => (
    <SettingsSearchPage
      key={page.id}
      section={page}
      meta={{
        level: layerLabel(page.layer),
        label: t(page.label),
        open: () => void router.navigate({ to: page.path, state: accountReturnState(origin) }),
        link: (
          <Link
            to={page.path}
            activeOptions={{ exact: true, includeSearch: false }}
            state={accountReturnState(origin)}
          />
        ),
      }}
    >
      <AccountPageContent section={page} origin={origin} />
    </SettingsSearchPage>
  ));
}

function WorkspaceSearchPages({
  accountId,
  workspace,
  entry,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  entry: WorkspaceEntry;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const layerLabel = useSettingsLayerLabel();
  const sections = workspaceSearchSections(workspace, useBillingConfigured());
  return sections.map((section) => (
    <SettingsSearchPage
      key={section.id}
      section={section}
      meta={{
        level: layerLabel(section.layer),
        label: t(section.label),
        open: () =>
          void router.navigate({
            to: '/$workspace/~/settings/$',
            params: { workspace: workspace.alias, _splat: section.id },
          }),
        link: (
          <Link
            to="/$workspace/~/settings/$"
            params={{ workspace: workspace.alias, _splat: section.id }}
          />
        ),
      }}
    >
      <WorkspaceScreenContent
        accountId={accountId}
        workspace={workspace}
        entry={entry}
        section={section}
        billingArrival={null}
        clearBillingArrival={() => {}}
      />
    </SettingsSearchPage>
  ));
}

function WorkspaceGateSearchPages({ alias }: { readonly alias: string }) {
  const account = useSignedInAccount();
  if (account.data === undefined) return account.isError ? null : <SettingsSearchWaiting />;
  const accountId = account.data.id;
  return (
    <WorkspaceGate
      accountId={accountId}
      alias={alias}
      loading={<SettingsSearchWaiting />}
      guest={() => null}
      searched
    >
      {(workspace, entry) => (
        <WorkspaceSearchPages accountId={accountId} workspace={workspace} entry={entry} />
      )}
    </WorkspaceGate>
  );
}

export function WorkspaceSettingsSearch({ alias }: { readonly alias: string | null }) {
  const origin = useAccountReturn({
    workspaceAlias: alias,
    workspaceName: null,
    brainAlias: null,
    brainName: null,
  });
  return (
    <SettingsSearchResultsPage>
      <AccountSearchPages origin={origin} />
      {alias === null ? null : <WorkspaceGateSearchPages alias={alias} />}
    </SettingsSearchResultsPage>
  );
}

function WorkspaceMembersScreen({
  accountId,
  workspace,
  entry,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  entry: WorkspaceEntry;
}) {
  const router = useRouter();
  const host = shellSettingsWriteHost(accountId);
  const account = useSignedInAccount();
  const scope = { layer: 'workspace', accountId, workspaceId: workspace.workspaceId } as const;
  const left = (remaining: readonly WorkspaceEntry[]) =>
    landAfterLeaving(router, accountId, remaining);
  const screen = deriveMembersScreen(entry);
  switch (screen.kind) {
    case 'personal':
      return <PersonalWorkspaceMembersScreen accountId={accountId} workspace={workspace} />;
    case 'directory':
      return (
        <WorkspaceMemberDirectorySection
          host={host}
          scope={scope}
          entry={entry}
          unavailable={(problem) => <SectionUnavailable {...problem} />}
          left={left}
        />
      );
    case 'managed':
      return (
        <WorkspaceMembersSection
          host={host}
          companyDomain={account.data?.companyDomain ?? null}
          scope={scope}
          entry={entry}
          location={workspace.name}
          open={settingsPageOpener(
            () =>
              void router.navigate({
                to: '/$workspace/~/settings/$',
                params: { workspace: workspace.alias, _splat: SETTINGS_MEMBERS_SECTION },
              }),
          )}
          unavailable={(problem) => <SectionUnavailable {...problem} />}
          left={left}
        />
      );
    default: {
      const exhaustive: never = screen;
      return exhaustive;
    }
  }
}

function PersonalWorkspaceMembersScreen({
  accountId,
  workspace,
}: {
  accountId: string;
  workspace: ShellWorkspace;
}) {
  const queries = shellQueries(accountId);
  const workspaces = useQuery(queries.workspaces());
  const hasTeamDestination =
    workspaces.data?.items.some((candidate) =>
      isBrainTransferTarget(candidate, workspace.workspaceId),
    ) === true;
  return hasTeamDestination ? (
    <PersonalWorkspaceMembersSection share={{ kind: 'move-to-team-workspace' }} />
  ) : (
    <PersonalWorkspaceMembersSection
      share={{
        kind: 'create-team-workspace',
        createTeamWorkspace: (
          <SettingsNavButton render={<Link to="/setup" search={{ start: 'team' }} />}>
            <Trans>Create a Team workspace</Trans>
          </SettingsNavButton>
        ),
      }}
    />
  );
}

function WorkspaceBillingScreen({
  accountId,
  workspace,
  billingArrival,
  clearBillingArrival,
}: {
  accountId: string;
  workspace: ShellWorkspace;
} & BillingArrivalRoute) {
  const { t } = useLingui();
  const host = shellSettingsWriteHost(accountId);
  const browserBillingUrl = isDesktopPage()
    ? new URL(
        workspaceSettingsPathById(workspace.workspaceId, WORKSPACE_BILLING_SECTION.id),
        configuredClients().cloudServer,
      ).href
    : null;
  return (
    <WorkspaceBillingSection
      host={host}
      scope={{ layer: 'workspace', accountId, workspaceId: workspace.workspaceId }}
      returned={billingArrival}
      clearReturn={clearBillingArrival}
      browserBillingUrl={browserBillingUrl}
      unavailable={(problem) => <SectionUnavailable {...problem} />}
      storageRow={<BillingStorageUsage accountId={accountId} workspace={workspace} />}
      membersLink={
        <SettingsNavButton
          render={
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace: workspace.alias, _splat: SETTINGS_MEMBERS_SECTION }}
              aria-label={t`Manage team`}
            />
          }
        >
          <Trans>Manage</Trans>
        </SettingsNavButton>
      }
    />
  );
}

function WorkspaceGeneralScreen({
  accountId,
  workspace,
  section,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  section: SettingsSection;
}) {
  const router = useRouter();
  const host = shellSettingsWriteHost(accountId);
  const configured = useBillingConfigured();
  const readsBilling = canReadSettingsSection(
    WORKSPACE_BILLING_SECTION,
    memberSettingsAccess(workspace, configured),
    brainCapabilities(),
  );
  return (
    <WorkspaceGeneralSection
      host={host}
      scope={{ layer: 'workspace', accountId, workspaceId: workspace.workspaceId }}
      location={workspace.name}
      open={settingsPageOpener(
        () =>
          void router.navigate({
            to: '/$workspace/~/settings/$',
            params: { workspace: workspace.alias, _splat: section.id },
          }),
      )}
      unavailable={(problem) => <SectionUnavailable {...problem} />}
      billing={{
        configured,
        link: readsBilling ? (
          <SettingsNavButton
            render={
              <Link
                to="/$workspace/~/settings/$"
                params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
              />
            }
          >
            <Trans>Billing</Trans>
          </SettingsNavButton>
        ) : null,
      }}
      deleted={(remaining) => {
        landAfterLeaving(router, accountId, remaining);
      }}
    />
  );
}

function WorkspaceSettingsContent({
  accountId,
  workspace,
  entry,
  section,
  billingArrival,
  clearBillingArrival,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  entry: WorkspaceEntry;
  section: SettingsSection;
} & BillingArrivalRoute) {
  const billingConfigured = useBillingConfigured();
  const access = memberSettingsAccess(workspace, billingConfigured);
  const sectionAccess = settingsSectionAccess(section, access, brainCapabilities());
  if (sectionAccess === 'pending')
    return (
      <SettingsPage
        arrivalPath={workspaceSettingsPath(workspace.alias, section.id)}
        section={section}
      >
        <MembershipPendingNotice />
      </SettingsPage>
    );
  if (sectionAccess === 'denied' && billingArrival !== null)
    return (
      <Navigate
        to="/$workspace/~/settings/$"
        params={{ workspace: workspace.alias, _splat: section.id }}
        search={{}}
        replace
      />
    );
  if (sectionAccess === 'denied')
    return (
      <SettingsPage
        arrivalPath={workspaceSettingsPath(workspace.alias, section.id)}
        section={section}
      >
        <SettingsNoAccess
          reason="role"
          workspaceName={workspace.name}
          workspaceAlias={workspace.alias}
        />
      </SettingsPage>
    );
  if (sectionAccess === 'not-applicable')
    return (
      <Navigate
        to="/$workspace/~/settings/$"
        params={{
          workspace: workspace.alias,
          _splat: workspaceSettingsLanding(access, brainCapabilities()),
        }}
        replace
      />
    );
  const home = section.home;
  if (home.kind === 'account')
    return (
      <Navigate
        to={home.path}
        state={accountReturnState(
          accountReturnFrom({
            workspaceAlias: workspace.alias,
            workspaceName: workspace.name,
            brainAlias: null,
            brainName: null,
          }),
        )}
        replace
      />
    );
  if (home.kind === 'screen')
    return (
      <WorkspaceScreenSection
        accountId={accountId}
        workspace={workspace}
        entry={entry}
        section={section}
        billingArrival={billingArrival}
        clearBillingArrival={clearBillingArrival}
      />
    );
  const exhaustive: never = home;
  return exhaustive;
}

export function WorkspaceSettingsPage({
  alias,
  sectionId,
  billingArrival = null,
  clearBillingArrival = () => {},
}: {
  alias: string;
  sectionId: string | undefined;
  billingArrival?: BillingArrival | null;
  clearBillingArrival?: () => void;
}) {
  const { t } = useLingui();
  const ended = useAccountSessionEnded();
  const searching = useSettingsSearching();
  const section = findSettingsSection('workspace', sectionId);
  if (section === null) return null;
  if (ended) {
    const arrivalPath = workspaceSettingsPath(alias, section.id);
    return (
      <WorkspaceSignedOutPage arrivalPath={arrivalPath}>
        <SettingsPageHeading arrivalPath={arrivalPath}>{t(section.label)}</SettingsPageHeading>
      </WorkspaceSignedOutPage>
    );
  }
  const keptUnderSearch = section.id === WORKSPACE_BILLING_SECTION.id;
  return (
    <>
      {searching ? <WorkspaceSettingsSearch alias={alias} /> : null}
      {searching && !keptUnderSearch ? null : (
        <div hidden={searching || undefined} className={searching ? undefined : 'contents'}>
          <WorkspaceSettingsBody
            alias={alias}
            section={section}
            billingArrival={billingArrival}
            clearBillingArrival={clearBillingArrival}
          />
        </div>
      )}
    </>
  );
}

function WorkspaceSettingsBody({
  alias,
  section,
  billingArrival,
  clearBillingArrival,
}: {
  alias: string;
  section: SettingsSection;
} & BillingArrivalRoute) {
  const { t } = useLingui();
  const account = useSignedInAccount();
  if (account.data === undefined)
    return account.isError ? (
      <ShellPageError
        title={t`Your account couldn't be loaded.`}
        failure={{ read: 'account', error: account.error }}
        onRetry={() => void account.refetch()}
        workspaceAlias={alias}
      />
    ) : (
      <WorkspaceSettingsSkeleton sectionId={section.id} />
    );
  const accountId = account.data.id;
  return (
    <WorkspaceGate
      accountId={accountId}
      alias={alias}
      watchMembership={
        section.id === SETTINGS_GENERAL_SECTION || section.id === SETTINGS_MEMBERS_SECTION
      }
      loading={<WorkspaceSettingsSkeleton sectionId={section.id} />}
      guest={(guest) => (
        <SettingsPage arrivalPath={workspaceSettingsPath(alias, section.id)} section={section}>
          <SettingsNoAccess reason="guest" workspaceName={guest.name} workspaceAlias={alias} />
        </SettingsPage>
      )}
    >
      {(workspace, entry) => (
        <WorkspaceSettingsContent
          accountId={accountId}
          workspace={workspace}
          entry={entry}
          section={section}
          billingArrival={billingArrival}
          clearBillingArrival={clearBillingArrival}
        />
      )}
    </WorkspaceGate>
  );
}

function BrainSettingsSectionMoved({
  workspace,
  brain,
  movedTo,
  sectionId,
}: {
  workspace: string;
  brain: string;
  movedTo: string;
  sectionId: string;
}) {
  const router = useRouter();
  useLayoutEffect(() => {
    const { pathname, searchStr, hash } = router.state.location;
    const from = shellBrainPath(workspace, brain);
    const to = shellBrainPath(workspace, movedTo);
    const moved =
      pathname === from || pathname.startsWith(`${from}/`)
        ? `${to}${pathname.slice(from.length)}`
        : `${to}/`;
    void router.navigate({
      href: brainSettingsHref(
        { pathname: moved, search: searchStr, hash: hash === '' ? '' : `#${hash}` },
        sectionId,
      ),
      replace: true,
    });
  }, [router, workspace, brain, movedTo, sectionId]);
  return null;
}

function CloudBrainSettingsDialogSections({
  inputs,
  section,
  sectionHref,
  open,
  onSelect,
  onClose,
  onClosed,
}: {
  inputs: BrainScreenInputs;
  section: SettingsSection & { readonly id: BrainScreenSectionId };
  sectionHref: (sectionId: string) => string;
  open: boolean;
  onSelect: (sectionId: string) => void;
  onClose: () => void;
  onClosed: () => void;
}) {
  const state = useBrainScreen(inputs);
  const capabilities = useSyncExternalStore(
    subscribeShownBrain,
    brainCapabilities,
    brainCapabilities,
  );
  const sections =
    state.kind === 'ready'
      ? settingsGroups('project', state.access, capabilities, section.id)
          .flatMap((group) => group.sections)
          .filter(isBrainScreenSection)
          .filter(
            (candidate) =>
              !state.screen.settingUp ||
              candidate.id === SETTINGS_GENERAL_SECTION ||
              candidate.id === section.id,
          )
      : [section];
  return (
    <BrainSettingsDialog
      open={open}
      brainName={inputs.brainName}
      sections={sections}
      section={section}
      sectionHref={sectionHref}
      onSelect={onSelect}
      onClose={onClose}
      onClosed={onClosed}
      searchResults={<BrainSettingsSearch {...inputs} />}
    >
      {state.kind === 'problem'
        ? state.problem
        : state.kind === 'loading'
          ? state.placeholder
          : BRAIN_SCREEN_SECTIONS[section.id](state.screen)}
    </BrainSettingsDialog>
  );
}

export function CloudBrainSettingsDialog({
  workspace,
  brain: brainAlias,
}: {
  workspace: string;
  brain: string;
}) {
  const router = useRouter();
  const brainPath = shellBrainPath(workspace, brainAlias);
  const requested = useRequestedBrainSettings(brainPath);
  const sectionHref = useBrainSettingsSectionHref();
  const [shownId, setShownId] = useState(requested);
  if (requested !== null && requested !== shownId) setShownId(requested);
  const { entry, movedTo, brainName } = useSettingsBrain(workspace, brainAlias);
  if (shownId === null) return null;
  const section = findSettingsSection('project', shownId);
  if (section === null || !hostOffersSettingsSection(section, brainCapabilities()))
    return requested === null ? null : <BrainGeneralRedirect />;
  if (movedTo !== null && requested !== null)
    return (
      <BrainSettingsSectionMoved
        workspace={workspace}
        brain={brainAlias}
        movedTo={movedTo}
        sectionId={section.id}
      />
    );
  return (
    <CloudBrainSettingsDialogSections
      inputs={{ workspace, brain: brainAlias, entry, brainName, sectionId: section.id }}
      section={section}
      sectionHref={sectionHref}
      open={requested !== null}
      onSelect={(sectionId) => void openBrainSettingsSection(router, sectionId)}
      onClose={() => closeBrainSettings(router, brainPath)}
      onClosed={() => setShownId(null)}
    />
  );
}
