import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { Trans } from '@lingui/react/macro';
import { CircleAlertIcon } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { ShellPageState } from '../ShellPageState';
import { usePresentedRoute } from '../use-shell-location';
import { BackgroundProcessNeedsYouActions } from './BackgroundProcessNeedsYouActions';
import { brainOpenFailureMessage, brainOpenFailureTitle } from './brain-open-failure-copy';

export function LocalBrainOpenFailed({
  failure,
  tryAgain,
  goHome,
}: {
  failure: Exclude<BrainOpenFailure, { kind: 'folder-not-found' }>;
  tryAgain: (stopHolder: boolean) => void;
  goHome: () => void;
}) {
  const { brainPath } = usePresentedRoute();
  const message = brainOpenFailureMessage(failure);
  return (
    <ShellPageState
      icon={<CircleAlertIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      announcement="alert"
      unopened
      title={brainOpenFailureTitle(failure)}
      description={
        message === null ? undefined : (
          <span dir="auto" className="wrap-anywhere">
            {message}
          </span>
        )
      }
    >
      <div className="flex flex-wrap justify-center gap-2">
        {failure.kind === 'held-by-another-app' && failure.canStopHolder ? (
          <Button onClick={() => tryAgain(true)}>
            <Trans>Stop it and open here</Trans>
          </Button>
        ) : null}
        {failure.kind === 'could-not-start' ? (
          <Button onClick={() => tryAgain(false)}>
            <Trans>Try again</Trans>
          </Button>
        ) : null}
        {failure.kind === 'background-process-needs-you' ? (
          <BackgroundProcessNeedsYouActions afterTryAgain={() => tryAgain(false)} />
        ) : null}
        {failure.kind === 'moved-to-cloud' && failure.conversion.state === 'converted' ? (
          <a
            href={failure.conversion.projectUrl}
            target="_blank"
            rel="noreferrer"
            className={buttonVariants()}
          >
            <Trans>Open in cloud</Trans>
          </a>
        ) : null}
        <Button variant="outline-mono" onClick={goHome}>
          <Trans>Go to Home</Trans>
        </Button>
      </div>
    </ShellPageState>
  );
}
