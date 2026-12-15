import { Trans, useLingui } from '@lingui/react/macro';
import { CloudOffIcon, WifiOffIcon } from 'lucide-react';
import { ConnectingBanner, cloudGaveUpCopy } from '@/components/ConnectingBanner';
import { useDocumentContext } from '@/editor/DocumentContext';
import { BrainSkeleton } from './BrainSkeleton';
import { brainConnectingView } from './brain-connecting-state';
import { requestArrivalFocus } from './brain-switch';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellPageState } from './ShellPageState';
import { ShellUnavailablePage } from './ShellUnavailablePage';
import { useQueryOnline } from './shell-data';
import { usePresentedRoute } from './use-shell-location';

function BrainNeedsConnection() {
  const { brainPath } = usePresentedRoute();
  return (
    <ShellPageState
      icon={<WifiOffIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      title={<Trans>This brain needs a connection</Trans>}
      description={
        <Trans>It hasn't been opened on this device yet. It opens once you're back online.</Trans>
      }
    />
  );
}

function BrainGaveUp() {
  const { t } = useLingui();
  const { workspaceAlias, brainPath } = usePresentedRoute();
  const { collabLastError, retryCollab } = useDocumentContext();
  return (
    <ShellUnavailablePage
      icon={<CloudOffIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      title={t`Couldn't open this brain`}
      description={cloudGaveUpCopy(collabLastError)}
      workspaceAlias={workspaceAlias}
      onRetry={() => {
        if (brainPath !== null) requestArrivalFocus(brainPath);
        retryCollab();
      }}
      onReconnect={retryCollab}
    />
  );
}

export function BrainConnecting() {
  return (
    <>
      <ShellCachedLanguage />
      <BrainConnectingState />
    </>
  );
}

function BrainConnectingState() {
  const { collabTerminal, collabLastError } = useDocumentContext();
  const online = useQueryOnline();
  const view = brainConnectingView(online, collabTerminal, collabLastError);
  const banner = <ConnectingBanner />;
  switch (view.kind) {
    case 'needs-connection':
      return <BrainNeedsConnection />;
    case 'gave-up':
      return <BrainGaveUp />;
    case 'connecting':
      return (
        <>
          {view.retrying && banner}
          <BrainSkeleton />
        </>
      );
  }
}
