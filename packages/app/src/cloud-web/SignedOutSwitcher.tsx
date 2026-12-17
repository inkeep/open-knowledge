import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronsUpDownIcon, LogInIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import { useId, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { ShellSidebarMenuButton, useShellSidebar } from '@/components/ui/shell-sidebar';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { ThisComputerAvatar, WorkspaceAvatar } from './ShellAvatar';
import { ThisComputerGroup, type ThisComputerPlace } from './ThisComputerGroup';
import type { AccountSignInAction } from './this-mac-home-inputs';

export function SignedOutSwitcher({
  thisComputer,
  signIn,
}: {
  thisComputer: ThisComputerPlace;
  signIn: AccountSignInAction;
}) {
  const { t } = useLingui();
  const { narrow } = useShellSidebar();
  const [open, setOpen] = useState(false);
  const signInLine = useId();
  const { label, current } = thisComputer;
  const { unavailable } = signIn;
  const chooseSignIn = () => {
    setOpen(false);
    if (unavailable !== null) unavailable.tryAgain();
    else if (signIn.waiting) signIn.stopWaiting();
    else signIn.start();
  };
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <ShellSidebarMenuButton
            size="md"
            aria-label={current ? t`${label}. Switch workspace` : t`Choose a workspace`}
          />
        }
      >
        {current ? <ThisComputerAvatar /> : <WorkspaceAvatar seed={null} name={null} />}
        {current ? (
          <span className="min-w-0 truncate font-semibold">{label}</span>
        ) : (
          <span className="truncate">
            <Trans>Choose a workspace</Trans>
          </span>
        )}
        <ChevronsUpDownIcon aria-hidden="true" className="ms-auto text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={narrow ? 'bottom' : 'inline-end'}
        align="start"
        className={cn('w-64', narrow && 'w-(--anchor-width)')}
        aria-label={t`Switch workspace`}
      >
        <ThisComputerGroup place={thisComputer} onChoose={() => setOpen(false)} />
        <DropdownMenuGroup>
          <DropdownMenuLabel variant="section">
            <Trans>Workspaces</Trans>
          </DropdownMenuLabel>
          {unavailable !== null ? (
            <p
              id={signInLine}
              className="flex items-center gap-2 px-2 py-1.5 text-muted-foreground text-xs"
            >
              <Trans>Sign-in isn't available right now</Trans>
            </p>
          ) : signIn.browserWaiting ? (
            <p
              id={signInLine}
              className="flex items-center gap-2 px-2 py-1.5 text-muted-foreground text-xs"
            >
              <Spinner aria-hidden="true" className="size-3" />
              <Trans>Continue in your browser to sign in</Trans>
            </p>
          ) : null}
          <DropdownMenuItem
            size="list"
            onClick={chooseSignIn}
            aria-describedby={
              unavailable !== null || signIn.browserWaiting ? signInLine : undefined
            }
          >
            {unavailable !== null ? (
              <RotateCcwIcon aria-hidden="true" />
            ) : signIn.waiting ? (
              <XIcon aria-hidden="true" />
            ) : (
              <LogInIcon aria-hidden="true" className="rtl:-scale-x-100" />
            )}
            <span>
              {unavailable !== null ? (
                <Trans>Try again</Trans>
              ) : signIn.waiting ? (
                <Trans>Cancel</Trans>
              ) : (
                <Trans>Sign in</Trans>
              )}
            </span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
