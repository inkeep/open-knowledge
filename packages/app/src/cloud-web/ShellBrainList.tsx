import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { PlusIcon, SearchIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useWatchedCreations } from '@/components/launcher/creation-watch';
import { failedCreationsIn } from '@/components/launcher/creation-watch-state';
import {
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuSkeleton,
} from '@/components/ui/base-sidebar';
import {
  ShellSidebarExpandedGroup,
  ShellSidebarGroupAction,
  ShellSidebarGroupActions,
  ShellSidebarGroupLabel,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { brainScopeFromPath } from '@/lib/brain-scope';
import { rememberLastOpenBrain, rememberLastWorkspace } from '@/lib/last-open-brain';
import { noteBrainOpening } from './brain-switch';
import { usePendingBrainRecords, withFailedWriting } from './failed-writing';
import { homeActionsShown } from './home-actions';
import { RailBrains } from './RailBrains';
import { type ShellBrainTreeHandle, ShellCloudBrainTree } from './ShellBrainTree';
import { preloadCreateBrainDialog, ShellCreateBrainDialog } from './ShellCreateBrainDialog';
import { ShellListStatus } from './ShellListStatus';
import { ShellLoadError } from './ShellLoadError';
import type { shellQueries } from './shell-data';
import {
  matchesShellBrain,
  type ShellBrainIdentity,
  type ShellWorkspace,
  shellBrains,
  withFailedCreations,
} from './shell-lists';
import { shellBrainPath } from './shell-paths';
import { useListedWorkspace } from './use-listed-workspace';
import { useReopeningBrains } from './use-reopening-brains';
import { classifyBrainsRead } from './workspace-home-state';

const PENDING_ROWS = ['first', 'second', 'third'] as const;
const BRAIN_ACTION_HOVER_CLASS =
  // oxlint-disable-next-line shadcn/no-restyle -- Project actions appear on hover with a fine pointer. ShellSidebarGroupAction has no showOnHover variant yet.
  '[@media(hover:hover)_and_(pointer:fine)]:not-group-hover/projects:not-group-focus-within/projects:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:not-group-hover/projects:not-group-focus-within/projects:pointer-events-none';

export function ShellBrainList({
  accountId,
  queries,
  workspace,
  currentBrain,
}: {
  accountId: string;
  queries: ReturnType<typeof shellQueries>;
  workspace: ShellWorkspace;
  currentBrain: ShellBrainIdentity | null;
}) {
  const { t } = useLingui();
  const brainsOptions = queries.brains(workspace.workspaceId);
  const query = useQuery(brainsOptions);
  const queryClient = useQueryClient();
  const refreshBrains = () => queryClient.invalidateQueries({ queryKey: brainsOptions.queryKey });
  const [finding, setFinding] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const newBrain = useRef<HTMLButtonElement>(null);
  const listed = useListedWorkspace(accountId, workspace.workspaceId);
  const createIn = homeActionsShown([], listed).newBrain ? listed : null;
  const brainDialogMounted = createIn !== null || createOpen;
  const findToggle = useRef<HTMLButtonElement>(null);
  const findPress = useRef<{ pointerId: number; open: boolean } | null>(null);
  const brainsWait = useReopeningBrains(accountId, workspace.workspaceId);
  const tree = useRef<ShellBrainTreeHandle>(null);
  const labelId = useId();
  const brainsLabel = useRef<HTMLDivElement>(null);
  const failedCreations = withFailedWriting(
    failedCreationsIn(useWatchedCreations(), workspace.workspaceId),
    usePendingBrainRecords(accountId),
    workspace.workspaceId,
  );
  const brains =
    query.data === undefined ? null : withFailedCreations(shellBrains(query.data), failedCreations);
  const view = classifyBrainsRead(brains, query.isError, brainsWait === 'restoring');
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const openingPath = brainScopeFromPath(pathname).brainPath;
  const openingName =
    brains?.find((brain) => shellBrainPath(workspace.alias, brain.alias) === openingPath)?.name ??
    null;

  useEffect(() => {
    if (openingPath !== null && openingName !== null) noteBrainOpening(openingPath, openingName);
  }, [openingPath, openingName]);
  const { railed } = useShellSidebar();
  const shownBrain = brains?.find((brain) => matchesShellBrain(brain, currentBrain));
  const shownBrainId = shownBrain?.availability === 'ready' ? shownBrain.brainId : null;

  useEffect(() => {
    rememberLastWorkspace(accountId, workspace.workspaceId);
  }, [accountId, workspace.workspaceId]);

  useEffect(() => {
    if (shownBrainId === null) return;
    rememberLastOpenBrain({ accountId, workspaceId: workspace.workspaceId }, shownBrainId);
  }, [accountId, workspace.workspaceId, shownBrainId]);

  if (railed) return <RailBrains active={currentBrain !== null} />;

  return (
    <ShellSidebarExpandedGroup className="group/projects">
      <ShellSidebarGroupLabel
        id={labelId}
        ref={brainsLabel}
        onBlur={({ currentTarget }) => {
          if (currentTarget.ownerDocument.activeElement !== currentTarget)
            currentTarget.removeAttribute('tabindex');
        }}
      >
        <Trans>Brains</Trans>
      </ShellSidebarGroupLabel>
      <ShellSidebarGroupActions>
        <ShellListStatus refreshing={false} />
        {view.kind === 'listed' ? (
          <ShellSidebarGroupAction
            ref={findToggle}
            aria-label={t`Find a brain`}
            aria-pressed={finding}
            className={finding || createOpen ? undefined : BRAIN_ACTION_HOVER_CLASS}
            onPointerDown={(event) => {
              if (event.isPrimary && event.button === 0)
                findPress.current = { pointerId: event.pointerId, open: !finding };
            }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={({ nativeEvent }) => {
              const press = findPress.current;
              findPress.current = null;
              tree.current?.toggleSearch(
                nativeEvent instanceof PointerEvent && nativeEvent.pointerId === press?.pointerId
                  ? press.open
                  : undefined,
              );
            }}
          >
            <SearchIcon aria-hidden="true" />
          </ShellSidebarGroupAction>
        ) : null}
        {createIn !== null ? (
          <ShellSidebarGroupAction
            ref={newBrain}
            aria-label={t`New brain`}
            className={
              finding || createOpen || brains?.length === 0 ? undefined : BRAIN_ACTION_HOVER_CLASS
            }
            onPointerEnter={preloadCreateBrainDialog}
            onFocus={preloadCreateBrainDialog}
            onClick={() => setCreateOpen(true)}
          >
            <PlusIcon aria-hidden="true" />
          </ShellSidebarGroupAction>
        ) : null}
      </ShellSidebarGroupActions>
      <SidebarGroupContent className="flex flex-col gap-1">
        {brainsWait === 'membership' &&
        (brains === null ? !query.isError : brains.length === 0) ? null : view.kind === 'failed' ? (
          <ShellLoadError
            message={<Trans>Brains couldn't be loaded.</Trans>}
            onRetry={() => void query.refetch()}
            onFocusedRetryLeave={() => {
              const label = brainsLabel.current;
              if (!label) return;
              label.tabIndex = -1;
              label.focus();
            }}
            className="px-2 py-1"
          />
        ) : view.kind === 'loading' ? (
          <SidebarMenu aria-label={t`Loading brains`}>
            {PENDING_ROWS.map((row) => (
              <li key={row}>
                <SidebarMenuSkeleton />
              </li>
            ))}
          </SidebarMenu>
        ) : view.kind === 'restoring' || view.kind === 'empty' ? (
          <p className="px-2 py-1 text-muted-foreground text-sm">
            {view.kind === 'restoring' ? (
              <Trans>Restoring brains</Trans>
            ) : (
              <Trans>No brains yet.</Trans>
            )}
          </p>
        ) : (
          <ShellCloudBrainTree
            ref={tree}
            workspace={workspace}
            brains={view.brains}
            currentBrainId={shownBrain?.brainId ?? null}
            refreshBrains={refreshBrains}
            findToggle={findToggle}
            onSearchOpenChange={setFinding}
          />
        )}
      </SidebarGroupContent>
      {listed !== null && brainDialogMounted ? (
        <ShellCreateBrainDialog
          accountId={accountId}
          workspace={listed}
          open={createOpen}
          onOpenChange={setCreateOpen}
          returnFocusRef={newBrain}
          refreshBrains={refreshBrains}
        />
      ) : null}
    </ShellSidebarExpandedGroup>
  );
}
