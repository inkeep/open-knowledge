import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { PlusIcon, SearchIcon } from 'lucide-react';
import { Fragment, useRef, useState } from 'react';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/base-dropdown-menu';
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
import { thisComputerTreeRows } from './brain-tree-rows';
import { useBackgroundProcessNeedsYou } from './desktop-window/background-process-message';
import { newWindowBrainOf } from './new-window-gesture';
import { RailBrains } from './RailBrains';
import { ShellBrainTree, type ShellBrainTreeHandle, ShellBrainTreeMenu } from './ShellBrainTree';
import { ShellListStatus } from './ShellListStatus';
import { ShellLoadError } from './ShellLoadError';
import { BRAIN_BADGE_LABELS } from './ThisMacBrainCard';
import { brainAvailabilityShape } from './this-mac-brain-availability';
import type { ThisMacBrainMenuActions } from './this-mac-home-inputs';
import { listedByRecent, useThisComputerBrains } from './use-this-computer-brains';
import { useThisMacBrainMenu } from './use-this-mac-brain-menu';

const PENDING_ROWS = ['first', 'second', 'third'] as const;
const BRAIN_ACTION_HOVER_CLASS =
  // oxlint-disable-next-line shadcn/no-restyle -- Brain actions appear on hover with a fine pointer. ShellSidebarGroupAction has no showOnHover variant yet.
  '[@media(hover:hover)_and_(pointer:fine)]:not-group-hover/projects:not-group-focus-within/projects:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:not-group-hover/projects:not-group-focus-within/projects:pointer-events-none';

export interface ThisMacBrainListInputs extends ThisMacBrainMenuActions {
  readonly currentBrainId: string | null;
  readonly openBrain: (brainId: string, arrival?: { readonly focus: 'files' | 'stay' }) => void;
  readonly newBrain: () => void;
}

export function ThisMacBrainList({
  currentBrainId,
  openBrain,
  newBrain,
  openBrainSettings,
  deleteMissingBrain,
  openInNewWindow,
  revealBrainFolder,
  platform,
}: ThisMacBrainListInputs) {
  const { t } = useLingui();
  const menuForBrain = useThisMacBrainMenu({
    openBrainSettings,
    deleteMissingBrain,
    openInNewWindow,
    revealBrainFolder,
    platform,
  });
  const router = useRouter();
  const brainHref = (brainId: string) =>
    router.buildLocation({ to: '/this-device/$brainId/', params: { brainId } }).href;
  const { brains, refreshing } = useThisComputerBrains();
  const needsYou = useBackgroundProcessNeedsYou();
  const [finding, setFinding] = useState(false);
  const brainsLabel = useRef<HTMLDivElement>(null);
  const findToggle = useRef<HTMLButtonElement>(null);
  const tree = useRef<ShellBrainTreeHandle>(null);
  const { railed } = useShellSidebar();
  const failure = brains !== null && 'tryAgain' in brains ? brains : null;
  const rows =
    brains === null || 'tryAgain' in brains
      ? null
      : thisComputerTreeRows(listedByRecent(brains).map(({ brain }) => brain));

  const badgeOf = (brain: LocalListedBrain) => brainAvailabilityShape(brain.availability).badge;
  const stateOf = (brain: LocalListedBrain) => {
    const badge = badgeOf(brain);
    return badge === null ? null : t(BRAIN_BADGE_LABELS[badge]);
  };

  if (railed) return <RailBrains active={currentBrainId !== null} />;

  return (
    <ShellSidebarExpandedGroup className="group/projects">
      <ShellSidebarGroupLabel
        ref={brainsLabel}
        onBlur={({ currentTarget }) => {
          if (currentTarget.ownerDocument.activeElement !== currentTarget)
            currentTarget.removeAttribute('tabindex');
        }}
      >
        <Trans>Brains</Trans>
      </ShellSidebarGroupLabel>
      <ShellSidebarGroupActions>
        <ShellListStatus refreshing={refreshing && !needsYou} worksOffline />
        {rows !== null && rows.size > 0 ? (
          <ShellSidebarGroupAction
            ref={findToggle}
            aria-label={t`Find a brain`}
            aria-pressed={finding}
            className={finding ? undefined : BRAIN_ACTION_HOVER_CLASS}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => tree.current?.toggleSearch()}
          >
            <SearchIcon aria-hidden="true" />
          </ShellSidebarGroupAction>
        ) : null}
        <ShellSidebarGroupAction
          aria-label={t`New brain`}
          className={finding || rows?.size === 0 ? undefined : BRAIN_ACTION_HOVER_CLASS}
          onClick={() => newBrain()}
        >
          <PlusIcon aria-hidden="true" />
        </ShellSidebarGroupAction>
      </ShellSidebarGroupActions>
      <SidebarGroupContent className="flex flex-col gap-1">
        {needsYou && (rows === null || rows.size === 0) ? null : failure !== null ? (
          <ShellLoadError
            message={<Trans>Brains couldn't be loaded.</Trans>}
            onRetry={() => failure.tryAgain()}
            onFocusedRetryLeave={() => {
              const label = brainsLabel.current;
              if (!label) return;
              label.tabIndex = -1;
              label.focus();
            }}
            worksOffline
            className="px-2 py-1"
          />
        ) : rows === null ? (
          <SidebarMenu aria-label={t`Loading brains`}>
            {PENDING_ROWS.map((row) => (
              <li key={row}>
                <SidebarMenuSkeleton />
              </li>
            ))}
          </SidebarMenu>
        ) : rows.size === 0 ? (
          <p className="px-2 py-1 text-muted-foreground text-sm">
            <Trans>No brains yet.</Trans>
          </p>
        ) : (
          <ShellBrainTree
            ref={tree}
            rows={rows}
            view={({ brain, title }) => {
              const state = stateOf(brain);
              return {
                name: brain.name,
                title,
                state: state === null ? null : { text: state },
                stateKey: badgeOf(brain) ?? '',
                opens: true,
                current: brain.id === currentBrainId,
              };
            }}
            href={({ brain }) => brainHref(brain.id)}
            brainOf={({ brain }) => newWindowBrainOf(brain)}
            open={({ brain }, { focus }) => openBrain(brain.id, { focus })}
            menu={({ brain }, close) => {
              const groups = menuForBrain(brain).filter((group) => group.length > 0);
              if (groups.length === 0) return null;
              return (
                <ShellBrainTreeMenu close={close}>
                  {groups.map((group, index) => (
                    <Fragment key={group.map((item) => item.label).join('\n')}>
                      {index > 0 ? <DropdownMenuSeparator /> : null}
                      {group.map((item) => (
                        <DropdownMenuItem
                          key={item.label}
                          variant={item.destructive ? 'destructive' : 'default'}
                          onClick={() => {
                            close();
                            item.onSelect();
                          }}
                        >
                          {item.icon}
                          {item.label}
                        </DropdownMenuItem>
                      ))}
                    </Fragment>
                  ))}
                </ShellBrainTreeMenu>
              );
            }}
            findToggle={findToggle}
            onSearchOpenChange={setFinding}
          />
        )}
      </SidebarGroupContent>
    </ShellSidebarExpandedGroup>
  );
}
