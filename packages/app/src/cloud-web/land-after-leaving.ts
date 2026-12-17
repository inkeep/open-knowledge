import { queryClient } from '@/lib/data/query-client';
import type { KnownWorkspace as WorkspaceEntry } from '@/lib/data/settings-reads';
import { readLastWorkspace } from '@/lib/last-open-brain';
import { ACCOUNT_WORKSPACES_PATH } from './account-return';
import { navigateToRemainingWorkspace, requestArrivalFocus } from './brain-switch';
import { navigateToThisComputerLanding } from './desktop-window/this-computer-landing';
import {
  type BrainsOpened,
  classifyBrainsOpened,
  deriveLandingByOpenings,
  deriveLandingWorkspace,
  landingWorkspaceOf,
} from './doorway-state';
import { shellQueries } from './shell-data';
import { type ShellWorkspace, shellBrains, shellWorkspaces } from './shell-lists';

type CloudWebRouter = Parameters<typeof navigateToRemainingWorkspace>[0];

function cachedOpening(accountId: string, workspace: ShellWorkspace): BrainsOpened {
  const page = queryClient.getQueryData(
    shellQueries(accountId).brains(workspace.workspaceId).queryKey,
  );
  return page === undefined
    ? { kind: 'never' }
    : classifyBrainsOpened({ kind: 'listed', brains: shellBrains(page) });
}

export function landAfterLeaving(
  router: CloudWebRouter,
  accountId: string,
  remaining: readonly WorkspaceEntry[],
): void {
  const choice = deriveLandingWorkspace(
    shellWorkspaces({ items: [...remaining], nextCursor: null }),
    readLastWorkspace(accountId),
  );
  const landing =
    choice.kind === 'compare-openings'
      ? deriveLandingByOpenings(
          choice.workspaces.map((workspace) => ({
            workspace,
            opened: cachedOpening(accountId, workspace),
          })),
        )
      : choice;
  if (landing.kind === 'this-computer') {
    void navigateToThisComputerLanding(router);
    return;
  }
  if (
    landing.kind === 'no-workspace' &&
    queryClient.getQueryData(shellQueries(accountId).workspaces().queryKey)?.otherWorkspaces?.length
  ) {
    requestArrivalFocus(ACCOUNT_WORKSPACES_PATH);
    void router.navigate({ to: ACCOUNT_WORKSPACES_PATH, replace: true });
    return;
  }
  const workspace = landingWorkspaceOf(landing);
  navigateToRemainingWorkspace(router, workspace === null ? [] : [workspace]);
}
