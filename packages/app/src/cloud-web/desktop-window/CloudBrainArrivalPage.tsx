import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { CloudOffIcon, LockIcon } from 'lucide-react';
import { useEffect } from 'react';
import { clients } from '@/lib/data/clients/installed-clients';
import { requestArrivalFocus } from '../brain-switch';
import { ShellUnavailablePage } from '../ShellUnavailablePage';
import { backgroundProcessRunning } from './background-process-status';
import type { UnshownCloudBrain } from './cloud-brain-entry';
import { DoorwayWaitsForBackgroundProcessPage } from './DoorwayWaitsForBackgroundProcessPage';
import { SignedOutPage } from './SignedOutPage';
import { useAccountSignInAction } from './sign-in-action';

function CloudBrainRefused({
  arrivalPath,
  namesPage,
}: {
  arrivalPath: string;
  namesPage: boolean;
}) {
  const { t } = useLingui();
  return (
    <ShellUnavailablePage
      icon={<LockIcon aria-hidden="true" />}
      reportable={false}
      arrivalPath={arrivalPath}
      title={namesPage ? t`This page isn't available` : t`This brain isn't available`}
      description={
        namesPage ? (
          <Trans context="unavailable page">
            It may have been moved or deleted, or you may not have access to it.
          </Trans>
        ) : (
          <Trans context="unavailable brain">
            It may have been moved or deleted, or you may not have access to it.
          </Trans>
        )
      }
      workspaceAlias={null}
    />
  );
}

function SignedOutArrival({ arrivalPath }: { arrivalPath: string }) {
  const signIn = useAccountSignInAction();
  return <SignedOutPage arrivalPath={arrivalPath} signIn={signIn} />;
}

export function CloudBrainArrivalPage({
  arrival,
  arrivalPath,
  namesPage,
}: {
  arrival: UnshownCloudBrain;
  arrivalPath: string;
  namesPage: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const tryAgain = () => {
    requestArrivalFocus(arrivalPath);
    void router.invalidate();
  };
  useEffect(() => {
    if (arrival.kind !== 'cannot-say') return;
    const thisComputer = clients().thisComputer;
    if (thisComputer === null) return;
    const { backgroundProcess } = thisComputer;
    let stopped = false;
    let retrying = false;
    let askedAgain = false;
    const retry = () => {
      if (retrying) {
        askedAgain = true;
        return;
      }
      retrying = true;
      void router.invalidate().finally(() => {
        retrying = false;
        if (stopped || !askedAgain) return;
        askedAgain = false;
        retry();
      });
    };
    const retryIfRunning = () => {
      if (backgroundProcessRunning(backgroundProcess.current())) retry();
    };
    const stopBackgroundProcess = backgroundProcess.subscribe(retryIfRunning);
    const stopSignals = clients().signals.subscribe((signal) => {
      if (signal === 'account' || signal === 'resync') retry();
    });
    retryIfRunning();
    return () => {
      stopped = true;
      stopBackgroundProcess();
      stopSignals();
    };
  }, [arrival.kind, router]);
  switch (arrival.kind) {
    case 'signed-out':
      return <SignedOutArrival arrivalPath={arrivalPath} />;
    case 'refused':
      return <CloudBrainRefused arrivalPath={arrivalPath} namesPage={namesPage} />;
    case 'background-process-needs-you':
      return <DoorwayWaitsForBackgroundProcessPage arrivalPath={arrivalPath} />;
    case 'unreachable':
      return (
        <ShellUnavailablePage
          icon={<CloudOffIcon aria-hidden="true" />}
          arrivalPath={arrivalPath}
          title={t`Couldn't open this brain`}
          description={<Trans>Check your connection and try again.</Trans>}
          workspaceAlias={null}
          onRetry={tryAgain}
          onReconnect={() => void router.invalidate()}
        />
      );
    case 'cannot-say':
      return (
        <ShellUnavailablePage
          icon={<CloudOffIcon aria-hidden="true" />}
          arrivalPath={arrivalPath}
          title={t`Your account couldn't be loaded.`}
          workspaceAlias={null}
          onRetry={tryAgain}
        />
      );
  }
}
