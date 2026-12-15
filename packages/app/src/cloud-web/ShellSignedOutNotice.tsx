import { Trans } from '@lingui/react/macro';
import { LogOutIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { SidebarHeader } from '@/components/ui/base-sidebar';
import { welcomeHref } from '@/components/welcome/welcome';
import { leaveDocumentAfterBrainSave } from '@/lib/brain-session-ended';

export function signInAgain(): void {
  const { pathname, search, hash } = window.location;
  const href = welcomeHref({ mode: 'login', next: `${pathname}${search}${hash}` });
  leaveDocumentAfterBrainSave(() => window.location.assign(href), 'sign-in');
}

export function ShellSignedOutAlert() {
  return (
    <Alert data-testid="shell-signed-out-notice">
      <LogOutIcon aria-hidden="true" />
      <AlertTitle>
        <Trans>You're signed out</Trans>
      </AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-2">
        <Trans>Sign in again to continue.</Trans>
        <Button size="sm" onClick={signInAgain}>
          <Trans>Sign in again</Trans>
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export function ShellSignedOutNotice() {
  return (
    <SidebarHeader>
      <ShellSignedOutAlert />
    </SidebarHeader>
  );
}
