import { Trans, useLingui } from '@lingui/react/macro';
import { Link, useRouter } from '@tanstack/react-router';
import { CircleAlertIcon } from 'lucide-react';
import { buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { isPlainActivation } from '../brain-switch';
import { ShellPageState } from '../ShellPageState';
import { goToThisComputerHome } from './local-brain-navigation';

export function LocalBrainUnopenable() {
  const { t } = useLingui();
  const router = useRouter();
  return (
    <ShellPageState
      icon={<CircleAlertIcon aria-hidden="true" />}
      arrivalPath={null}
      unopened
      title={t`This brain can't be opened`}
      description={
        <>
          <p>
            <Trans>Its address doesn't match a brain this version of OpenKnowledge can open.</Trans>
          </p>
          <p>
            <Trans>
              If it was a brain for a folder on this device, open that folder again and follow any
              steps shown.
            </Trans>
          </p>
          <p>
            <Trans>
              A folder added again gets its pages back from its files, but not its comments or page
              history.
            </Trans>
          </p>
        </>
      }
    >
      <Link
        to="/this-device/"
        activeOptions={{ exact: true }}
        className={cn(
          buttonVariants({ variant: 'outline-mono' }),
          'forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid',
        )}
        onClick={(event) => {
          if (!isPlainActivation(event)) return;
          event.preventDefault();
          void goToThisComputerHome(router);
        }}
      >
        <Trans>Go to Home</Trans>
      </Link>
    </ShellPageState>
  );
}
