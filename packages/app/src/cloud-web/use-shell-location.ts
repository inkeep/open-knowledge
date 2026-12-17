import { useQuery } from '@tanstack/react-query';
import { useMatches, useParams, useRouterState } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { useBrowserBrainName } from '@/lib/brain-capabilities';
import { getBrainScope, subscribeBrainScope } from '@/lib/brain-scope';
import { isAccountPageRoute } from './account-return';
import type { SettingsView } from './settings-sections';
import { shellQueries, skippedAccountQuery } from './shell-data';
import { type ShellBrain, type ShellBrainIdentity, shellWorkspaces } from './shell-lists';
import type { ShellOpenBrain } from './shell-notifications';
import {
  deriveShellPlace,
  isThisComputerRoute,
  type ShellPlace,
  settingsViewOf,
  shellPlaceBrainPath,
  shellPlacePagePath,
  shellPlaceSettingsView,
} from './shell-place-state';
import { useAddressCloudBrain } from './use-address-cloud-brain';
import { useRouteWorkspace } from './use-route-workspace';

interface ShellLocation {
  readonly place: ShellPlace;
  readonly workspaceAlias: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly brainAlias: string | null;
  readonly brainName: string | null;
  readonly brainAudience: ShellBrain['audience'];
  readonly settings: boolean;
}

export interface PresentedRoute {
  readonly place: ShellPlace;
  readonly workspaceAlias: string | null;
  readonly brainAlias: string | null;
  readonly brainPath: string | null;
  readonly pagePath: string | null;
  readonly settingsView: SettingsView | null;
  readonly settingsSection: string | null;
}

const BRAIN_PAGE_PATH = /^(\/[^/]+\/[^/]+)\/~\/(?!settings(?:\/|$))/i;

function shellPlaceOf(pathname: string): string {
  return BRAIN_PAGE_PATH.exec(pathname)?.[1] ?? pathname.replace(/\/$/, '');
}

export function useShellLeaving(): boolean {
  return useRouterState({
    select: (state) =>
      state.status === 'pending' &&
      state.resolvedLocation !== undefined &&
      shellPlaceOf(state.location.pathname) !== shellPlaceOf(state.resolvedLocation.pathname),
  });
}

export function useShellLocationResolved(): boolean {
  return useRouterState({
    select: (state) =>
      state.status !== 'pending' || state.location.pathname === state.resolvedLocation?.pathname,
  });
}

export function usePresentedRoute(): PresentedRoute {
  const params = useParams({ strict: false });
  const settingsView = useMatches({
    select: (matches) => settingsViewOf(matches.map((match) => match.routeId)),
  });
  const accountPagePath = useMatches({
    select: (matches) =>
      matches.find((match) => isAccountPageRoute(match.routeId))?.pathname ?? null,
  });
  const onThisComputer = useMatches({
    select: (matches) => matches.some((match) => isThisComputerRoute(match.routeId)),
  });
  const cloudBrainServer = useMatches({
    select: (matches) => {
      const match = matches.find(
        (candidate) =>
          candidate.routeId === '/cloud_brain/$brainId' || candidate.routeId === '/cloud_page',
      );
      return match === undefined ? undefined : (match.search.server ?? null);
    },
  });
  const cloudPagePath = useMatches({
    select: (matches) => {
      const match = matches.find((candidate) => candidate.routeId === '/cloud_page');
      return match?.status === 'success' || match?.status === 'pending'
        ? (match.search.path ?? null)
        : null;
    },
  });
  const workspaceAlias = params.workspace ?? null;
  const brainAlias = params.brain ?? null;
  const place = deriveShellPlace({
    workspace: workspaceAlias,
    brain: brainAlias,
    settingsView,
    accountPagePath,
    section: params._splat ?? null,
    ...(onThisComputer ? { thisComputer: { brainId: params.brainId ?? null } } : {}),
    ...(cloudBrainServer === undefined
      ? {}
      : {
          cloudBrain: {
            brainId: params.brainId ?? null,
            server: cloudBrainServer,
            ...(cloudPagePath === null ? {} : { path: cloudPagePath }),
          },
        }),
  });
  return {
    place,
    workspaceAlias,
    brainAlias,
    brainPath: shellPlaceBrainPath(place),
    pagePath: shellPlacePagePath(place),
    settingsView: shellPlaceSettingsView(place),
    settingsSection: place.kind === 'workspace-settings' ? place.section : null,
  };
}

export function useShellListLocation(accountId: string | null) {
  const route = usePresentedRoute();
  const address = useAddressCloudBrain(route.place, route.workspaceAlias, route.brainAlias);
  const cloud =
    address.kind === 'brain' && address.brain.account.accountId === accountId ? address : null;
  const brain: ShellBrainIdentity | null =
    cloud !== null
      ? { brainId: cloud.brain.brainId }
      : route.brainAlias === null
        ? null
        : { alias: route.brainAlias };
  return { route, cloud, brain };
}

export function useShellWorkspace(accountId: string | null) {
  const { route, cloud, brain } = useShellListLocation(accountId);
  const queries = accountId === null ? null : shellQueries(accountId);
  const workspaces = useQuery({
    ...(queries?.workspaces() ?? skippedAccountQuery),
    enabled: cloud === null && accountId !== null && route.workspaceAlias !== null,
  });
  const workspace =
    cloud !== null
      ? cloud.workspace
      : accountId === null || route.workspaceAlias === null || workspaces.data === undefined
        ? undefined
        : shellWorkspaces(workspaces.data).find((listed) => listed.alias === route.workspaceAlias);
  const openBrain: ShellOpenBrain | null =
    route.place.kind === 'project' && brain !== null
      ? { path: route.place.brainPath, identity: brain }
      : null;
  return { route, cloud, queries, workspace, brain, openBrain };
}

function useScopedBrainPath(): string | null {
  return useSyncExternalStore(
    subscribeBrainScope,
    () => getBrainScope().brainPath,
    () => null,
  );
}

export function useShellLocation(): ShellLocation {
  const { place, workspaceAlias, brainAlias, brainPath, settingsView } = usePresentedRoute();
  const cloud = useAddressCloudBrain(place, workspaceAlias, brainAlias);
  const { workspace, brains } = useRouteWorkspace(cloud.kind === 'brain' ? null : workspaceAlias);
  const openBrainName = useBrowserBrainName();
  const scopedBrainPath = useScopedBrainPath();
  const listed =
    brainAlias === null ? null : (brains?.find((brain) => brain.alias === brainAlias) ?? null);
  const openName = brainPath !== null && scopedBrainPath === brainPath ? openBrainName : null;
  if (cloud.kind === 'brain')
    return {
      place,
      workspaceAlias,
      workspaceId: cloud.workspace?.workspaceId ?? null,
      workspaceName: cloud.workspace?.name ?? null,
      brainAlias,
      brainName: cloud.listed?.name ?? cloud.name,
      brainAudience: cloud.listed?.audience ?? null,
      settings: settingsView !== null,
    };
  return {
    place,
    workspaceAlias,
    workspaceId: workspace?.workspaceId ?? null,
    workspaceName: workspace?.name ?? null,
    brainAlias,
    brainName: listed?.name ?? openName,
    brainAudience: listed?.audience ?? null,
    settings: settingsView !== null,
  };
}
