import { Trans, useLingui } from '@lingui/react/macro';
import { ExternalLink, LogOut } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Button } from '@/components/ui/base-button';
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
import { useDocumentContext } from '@/editor/DocumentContext';
import { workspaceSettingsUrl } from '@/lib/account-links';
import { useControlPlane } from '@/lib/brain-capabilities';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { useCloudWindowSignOut } from './settings/useCloudWindowSignOut';

function useAccountSignOut() {
  const controlPlane = useControlPlane();
  const links = controlPlane.kind === 'cloud' ? controlPlane.links : null;
  const { principal } = useDocumentContext();
  const signOut = useCloudWindowSignOut(principal);
  return { links, principal, signOut };
}

export function AccountSignOutHandoff({
  onSignOutChange,
}: {
  onSignOutChange: (signOut: (() => void) | null) => void;
}) {
  const { links, principal, signOut } = useAccountSignOut();
  const run = links && principal ? signOut : null;
  const latest = useRef(run);
  useLayoutEffect(() => {
    latest.current = run;
  });
  const available = run !== null;
  useEffect(() => {
    if (!available) return;
    onSignOutChange(() => latest.current?.());
    return () => onSignOutChange(null);
  }, [available, onSignOutChange]);
  return null;
}

export function AccountMenu() {
  const { t } = useLingui();
  const { links, principal, signOut } = useAccountSignOut();
  if (!links || !principal || signOut === null) return null;

  const displayName = principal.displayName || principal.displayEmail;
  const email = principal.displayEmail;
  const billingUrl = workspaceSettingsUrl(links, 'billing');

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={t`Account menu for ${displayName}`}
            data-testid="account-menu-trigger"
          />
        }
      >
        <PersonAvatar
          seed={email || principal.id}
          name={displayName}
          image={principal.displayImage ?? null}
          className="size-5"
        />
        <span className="max-w-32 truncate">{displayName}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-(--anchor-width) min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="font-normal">
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{displayName}</span>
              {hasDistinctPersonDetail(displayName, email) ? (
                <span className="truncate text-muted-foreground text-xs">{email}</span>
              ) : null}
            </span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLinkItem
          href={billingUrl}
          target="_blank"
          rel="noopener noreferrer"
          closeOnClick
          onClick={(event) => dispatchExternalLinkClick(event, billingUrl)}
        >
          <ExternalLink aria-hidden="true" className="text-muted-foreground" />
          <Trans>Billing</Trans>
        </DropdownMenuLinkItem>
        <DropdownMenuItem onClick={signOut}>
          <LogOut aria-hidden="true" className="text-muted-foreground" />
          <Trans>Sign out</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
