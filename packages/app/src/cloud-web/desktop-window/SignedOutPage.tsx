import { useLingui } from '@lingui/react/macro';
import { LogOutIcon } from 'lucide-react';
import { useLayoutEffect } from 'react';
import { Button } from '@/components/ui/base-button';
import { requestArrivalFocus } from '../brain-switch';
import { focusLeftOnShellPage } from '../ShellPage';
import { ShellPageState } from '../ShellPageState';
import { PageSaysBackgroundProcessNeedsYou } from './background-process-message';
import { useAccountSignInAction } from './sign-in-action';

export function SignedOutPage({ arrivalPath }: { arrivalPath: string }) {
  const { t } = useLingui();
  const signIn = useAccountSignInAction();
  const { unavailable } = signIn;
  useLayoutEffect(() => {
    if (focusLeftOnShellPage()) requestArrivalFocus(arrivalPath);
  }, [arrivalPath]);
  if (window.okDesktop?.config?.cloudServer === null)
    return (
      <ShellPageState
        icon={<LogOutIcon aria-hidden="true" />}
        arrivalPath={arrivalPath}
        title={t`Local brains only`}
        description={t`Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen to connect Cloud`}
        announcement="status"
        unopened
      />
    );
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
