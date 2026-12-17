import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { ArrowLeftIcon } from 'lucide-react';
import { type ComponentProps, useSyncExternalStore } from 'react';
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
} from '@/components/ui/base-sidebar';
import {
  ShellSidebarGroupLabel,
  ShellSidebarMenuButton,
  ShellSidebarMenuIcon,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { subscribeShownBrain } from '@/lib/brain-scope';
import {
  type SettingsSearch,
  useSettingsSearching,
  useSettingsSearchValue,
} from '@/settings/search/settings-search';
import { AccountPagesNav } from './AccountPagesNav';
import { type AccountReturn, useAccountReturn } from './account-return';
import { isPlainActivation, requestArrivalFocus, switchToBrain } from './brain-switch';
import { SettingsNavItem } from './SettingsNavItem';
import { SettingsSearchMenuResults, SettingsSidebarSearch } from './SettingsSearch';
import { useSettingsLayerLabel } from './settings-layer-label';
import { type SettingsLayer, type SettingsLayerGroup, settingsGroups } from './settings-sections';
import { useGuestWorkspace } from './shared-files';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';
import { type ShellWorkspace, shellWorkspaces } from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { useBillingConfigured } from './use-billing-configured';
import { useRouteWorkspace } from './use-route-workspace';
import { usePresentedRoute } from './use-shell-location';

type ShellSidebarMenuButtonRender = ComponentProps<typeof ShellSidebarMenuButton>['render'];

interface SettingsViewer {
  readonly member: boolean;
  readonly guestName: string | null;
}

export function useSettingsViewer(
  workspaceAlias: string | null,
  workspace: ShellWorkspace | null,
): SettingsViewer {
  const account = useSignedInAccount();
  const accountId = workspaceAlias === null ? null : (account.data?.id ?? null);
  const listed = useQuery({
    ...(accountId === null ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: accountId !== null,
  });
  const memberships = listed.data === undefined ? null : shellWorkspaces(listed.data);
  const guest = useGuestWorkspace(
    accountId,
    workspace === null ? workspaceAlias : null,
    memberships,
  );
  return {
    member: workspace !== null || memberships === null,
    guestName: guest.kind === 'guest' ? guest.workspace.name : null,
  };
}

const BACK_TO_BRAIN = msg`Back to brain`;
const BACK_TO_APP = msg`Back to app`;

function BackLink({
  label,
  render,
}: {
  label: MessageDescriptor;
  render: ShellSidebarMenuButtonRender;
}) {
  const { t } = useLingui();
  return (
    <ShellSidebarMenuButton
      render={render}
      // oxlint-disable-next-line shadcn/no-restyle -- Muted back link above the settings nav. No muted menu button variant yet.
      className="text-1sm text-muted-foreground"
    >
      <ShellSidebarMenuIcon>
        <ArrowLeftIcon aria-hidden="true" className="rtl:rotate-180" />
      </ShellSidebarMenuIcon>
      <span>{t(label)}</span>
    </ShellSidebarMenuButton>
  );
}

function addressPathname(href: string): string {
  return new URL(href, window.location.origin).pathname;
}

function BackFromWorkspaceSettings({
  workspaceAlias,
  returnPath,
}: {
  workspaceAlias: string;
  returnPath: string | null;
}) {
  const router = useRouter();
  const { brains, refetchBrains } = useRouteWorkspace(workspaceAlias);
  const [returnWorkspace, returnBrain] = addressPathname(returnPath ?? '/')
    .split('/')
    .filter(Boolean);
  const brain =
    returnWorkspace === workspaceAlias && returnBrain !== undefined
      ? (brains?.find(
          (candidate) => candidate.alias === returnBrain && candidate.availability === 'ready',
        ) ?? null)
      : null;
  if (brain === null)
    return (
      <BackLink
        label={BACK_TO_APP}
        render={
          <Link
            to="/$workspace"
            params={{ workspace: workspaceAlias }}
            activeOptions={{ exact: true }}
            onClick={(event) => {
              if (isPlainActivation(event)) requestArrivalFocus(workspaceHomePath(workspaceAlias));
            }}
          />
        }
      />
    );
  return (
    <BackLink
      label={BACK_TO_BRAIN}
      render={
        <Link
          to="/$workspace/$brain/"
          params={{ workspace: workspaceAlias, brain: brain.alias }}
          activeOptions={{ exact: true }}
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            void switchToBrain(router, {
              workspace: workspaceAlias,
              brain: brain.alias,
              name: brain.name,
              refreshBrains: refetchBrains,
              focus: 'heading',
            });
          }}
        />
      }
    />
  );
}

type ShellSettingsNavProps =
  | {
      view: 'account';
      workspaceAlias: null;
      returnPath: null;
    }
  | {
      view: 'workspace';
      workspaceAlias: string;
      returnPath: string | null;
    };

const NO_PAGES: ReturnType<SettingsSearch['pages']> = [];

const OTHER_LEVEL_ORDER: readonly SettingsLayer[] = [
  'project',
  'you-in-project',
  'workspace',
  'you-in-workspace',
  'account',
  'device',
];

function SearchedOtherLevels({ shown }: { readonly shown: readonly SettingsLayer[] }) {
  const layerLabel = useSettingsLayerLabel();
  const pages = useSettingsSearchValue((search) => search.pages(), NO_PAGES).filter(
    (page) => !shown.includes(page.section.layer),
  );
  return OTHER_LEVEL_ORDER.map((layer) => {
    const matched = pages.filter((page) => page.section.layer === layer);
    if (matched.length === 0) return null;
    const label = layerLabel(layer);
    return (
      <SidebarGroup key={layer}>
        <ShellSidebarGroupLabel>{label}</ShellSidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu aria-label={label}>
            {matched.map((page) => (
              <SettingsNavItem key={page.key} section={page.section} render={page.link} />
            ))}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    );
  });
}

function SettingsSectionGroups({
  groups,
  accountPages,
  accountReturn,
  sectionLink,
}: {
  readonly groups: readonly SettingsLayerGroup[];
  readonly accountPages: ReturnType<typeof useAccountSettingsPages>;
  readonly accountReturn: AccountReturn | null;
  readonly sectionLink: (sectionId: string) => ShellSidebarMenuButtonRender;
}) {
  const layerLabel = useSettingsLayerLabel();
  const { narrow } = useShellSidebar();
  const searching = useSettingsSearching();
  if (narrow && searching) return <SettingsSearchMenuResults />;
  return (
    <SidebarContent className="scroll-fade-mask">
      {groups.map((group) => {
        const pages =
          group.layer === 'account' || group.layer === 'device'
            ? accountPages.filter((page) => page.layer === group.layer)
            : null;
        if (pages?.length === 0) return null;
        const label = layerLabel(group.layer);
        return (
          <SidebarGroup key={group.layer}>
            <ShellSidebarGroupLabel>{label}</ShellSidebarGroupLabel>
            <SidebarGroupContent>
              {pages !== null ? (
                <AccountPagesNav origin={accountReturn} pages={pages} label={label} />
              ) : (
                <SidebarMenu aria-label={label}>
                  {group.sections.map((section) => (
                    <SettingsNavItem
                      key={section.id}
                      section={section}
                      render={sectionLink(section.id)}
                    />
                  ))}
                </SidebarMenu>
              )}
            </SidebarGroupContent>
          </SidebarGroup>
        );
      })}
      {searching ? <SearchedOtherLevels shown={groups.map((group) => group.layer)} /> : null}
    </SidebarContent>
  );
}

export function ShellSettingsNav({ view, workspaceAlias, returnPath }: ShellSettingsNavProps) {
  const { workspace } = useRouteWorkspace(workspaceAlias, view === 'workspace');
  const viewer = useSettingsViewer(workspaceAlias, workspace);
  const { settingsSection } = usePresentedRoute();
  const accountReturn = useAccountReturn({
    workspaceAlias,
    workspaceName: workspace?.name ?? viewer.guestName,
    brainAlias: null,
    brainName: null,
  });
  const billingConfigured = useBillingConfigured();
  const accountPages = useAccountSettingsPages();
  const capabilities = useSyncExternalStore(
    subscribeShownBrain,
    brainCapabilities,
    brainCapabilities,
  );
  const groups = settingsGroups(
    view,
    {
      member: viewer.member,
      ...(workspace?.kind === undefined ? {} : { kind: workspace.kind }),
      canUpdate: workspace?.canUpdate === true,
      pendingGeneral: workspace?.pendingGeneral,
      ...(billingConfigured === undefined ? {} : { billingConfigured }),
    },
    capabilities,
    settingsSection,
  );

  return (
    <>
      <SidebarHeader
        // oxlint-disable-next-line shadcn/no-restyle -- The first group's padding already separates it from the back link, so a full bottom pad leaves more space below it than above.
        className="pb-1"
      >
        <SettingsSidebarSearch
          back={
            <SidebarMenu>
              <SidebarMenuItem>
                {workspaceAlias === null ? (
                  <BackLink label={BACK_TO_APP} render={<Link to="/" />} />
                ) : (
                  <BackFromWorkspaceSettings
                    workspaceAlias={workspaceAlias}
                    returnPath={returnPath}
                  />
                )}
              </SidebarMenuItem>
            </SidebarMenu>
          }
        />
      </SidebarHeader>
      <SettingsSectionGroups
        groups={groups}
        accountPages={accountPages}
        accountReturn={accountReturn}
        sectionLink={(sectionId) =>
          workspaceAlias === null ? undefined : (
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace: workspaceAlias, _splat: sectionId }}
            />
          )
        }
      />
    </>
  );
}
