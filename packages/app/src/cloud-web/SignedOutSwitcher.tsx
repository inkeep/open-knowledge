import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronsUpDownIcon, LogInIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Command, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import { ShellSidebarMenuButton } from '@/components/ui/shell-sidebar';
import { Spinner } from '@/components/ui/spinner';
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
  const choices = useRef<HTMLDivElement>(null);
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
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
      </PopoverTrigger>
      <PopoverContent
        side="inline-end"
        align="start"
        className="w-64 p-0"
        aria-label={t`Switch workspace`}
        initialFocus={() => choices.current ?? true}
      >
        <Command loop>
          <CommandList ref={choices} label={t`Switch workspace`}>
            <ThisComputerGroup place={thisComputer} onChoose={() => setOpen(false)} />
            <CommandGroup heading={t`Workspaces`}>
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
              <CommandItem
                value="sign-in"
                onSelect={chooseSignIn}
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
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
