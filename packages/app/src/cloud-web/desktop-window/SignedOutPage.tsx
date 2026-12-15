import { useLingui } from '@lingui/react/macro';
import { LogOutIcon } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { ShellPageState } from '../ShellPageState';
import type { AccountSignInAction } from '../this-mac-home-inputs';
import { PageSaysBackgroundProcessNeedsYou } from './background-process-message';

export function SignedOutPage({
  arrivalPath,
  signIn,
}: {
  arrivalPath: string;
  signIn: AccountSignInAction;
}) {
  const { t } = useLingui();
  const { unavailable } = signIn;
  return (
    <ShellPageState
      icon={<LogOutIcon aria-hidden="true" className="rtl:-scale-x-100" />}
      arrivalPath={arrivalPath}
      title={t`You're signed out`}
      description={
        unavailable !== null
          ? t`Sign-in isn't available right now`
          : signIn.browserWaiting
            ? t`Continue in your browser to sign in`
            : t`Sign in to continue`
      }
      announcement="status"
      unopened
    >
      {unavailable === null ? null : <PageSaysBackgroundProcessNeedsYou />}
      <Button
        onClick={() =>
          unavailable !== null
            ? unavailable.tryAgain()
            : signIn.waiting
              ? signIn.stopWaiting()
              : signIn.start()
        }
      >
        {unavailable !== null ? t`Try again` : signIn.waiting ? t`Cancel` : t`Sign in`}
      </Button>
    </ShellPageState>
  );
}
