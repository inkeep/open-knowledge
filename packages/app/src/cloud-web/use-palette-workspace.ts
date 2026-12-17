import { useQuery } from '@tanstack/react-query';
import { useAccountReturn } from './account-return';
import { shellQueries, skippedAccountQuery } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { useLandingWorkspace } from './use-landing-workspace';
import { usePresentedRoute } from './use-shell-location';

export interface PaletteWorkspaceAlias {
  readonly alias: string | null;
  readonly status: 'known' | 'loading' | 'failed';
}

export function usePaletteWorkspaceAlias(accountId: string | null): PaletteWorkspaceAlias {
  const { workspaceAlias, place } = usePresentedRoute();
  const origin = useAccountReturn();
  const needsLanding =
    accountId !== null &&
    workspaceAlias === null &&
    origin === null &&
    place.kind === 'account-settings';
  const listed = useQuery({
    ...(accountId === null ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: needsLanding,
  });
  const workspaces = listed.data === undefined ? [] : shellWorkspaces(listed.data);
  const landing = useLandingWorkspace(
    accountId,
    workspaces,
    needsLanding && listed.data !== undefined,
  );
  if (workspaceAlias !== null) return { alias: workspaceAlias, status: 'known' };
  if (origin !== null) return { alias: origin.workspace, status: 'known' };
  if (!needsLanding) return { alias: null, status: 'known' };
  if (landing.data !== undefined) return { alias: landing.data?.alias ?? null, status: 'known' };
  return { alias: null, status: listed.isError || landing.isError ? 'failed' : 'loading' };
}
