import { Trans, useLingui } from '@lingui/react/macro';
import { Link, useRouter } from '@tanstack/react-router';
import { ChevronsUpDownIcon, LogOutIcon, SettingsIcon } from 'lucide-react';
import { PersonAvatar } from '@/components/PersonAvatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { ShellSidebarMenuButton, useShellSidebar } from '@/components/ui/shell-sidebar';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';
import { accountReturnState, useAccountReturn } from './account-return';
import { isPlainActivation, openShellPage } from './brain-switch';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { useShellLocation } from './use-shell-location';
import { useShellSignOut } from './use-shell-sign-out';

export interface ShellAccount {
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
}

export function ShellAccountMenu({
  accountId,
  account,
  brainSignOut,
}: {
  accountId: string;
  account: ShellAccount;
  brainSignOut: (() => void) | null;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const accountReturn = useAccountReturn(useShellLocation());
  const displayName = account.name || account.email;
  const { busy, requestSignOut, dialogs } = useShellSignOut(accountId, brainSignOut);
  const [settingsPage] = useAccountSettingsPages();
  const { narrow } = useShellSidebar();

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <ShellSidebarMenuButton size="lg" aria-label={t`Account menu for ${displayName}`} />
          }
        >
          <PersonAvatar seed={account.email} name={displayName} image={account.image} />
          <span className="min-w-0 truncate font-medium">{displayName}</span>
          <ChevronsUpDownIcon aria-hidden="true" className="ms-auto text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side={narrow ? 'top' : 'inline-end'}
          align="start"
          className={cn('min-w-56', narrow && 'w-(--anchor-width)')}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel
              // oxlint-disable-next-line shadcn/no-restyle -- Account name and email, not a group heading. No label variant for this yet.
              className="flex min-w-0 flex-col font-normal text-1sm text-foreground"
            >
              <span className="truncate">{displayName}</span>
              {hasDistinctPersonDetail(displayName, account.email) ? (
                <span className="truncate text-muted-foreground">{account.email}</span>
              ) : null}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          {settingsPage === undefined ? null : (
            <DropdownMenuLinkItem
              closeOnClick
              render={
                <Link
                  to={settingsPage.path}
                  state={accountReturnState(accountReturn)}
                  onClick={(event) => {
                    if (!isPlainActivation(event)) return;
                    event.preventDefault();
                    void openShellPage(router, {
                      name: t(settingsPage.label),
                      arrivalPath: settingsPage.path,
                      focus: 'heading',
                      navigate: () =>
                        router.navigate({
                          to: settingsPage.path,
                          state: accountReturnState(accountReturn),
                        }),
                    });
                  }}
                />
              }
            >
              <SettingsIcon aria-hidden="true" className="text-muted-foreground" />
              <Trans>Settings</Trans>
            </DropdownMenuLinkItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onClick={requestSignOut}>
            <LogOutIcon aria-hidden="true" className="text-muted-foreground" />
            <Trans>Sign out</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {dialogs}
    </>
  );
}
