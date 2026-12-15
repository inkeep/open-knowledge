import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/ui/base-button';
import {
  reportBackgroundProcessProblem,
  tryBackgroundProcessAgain,
  usePageSaysBackgroundProcessNeedsYou,
} from './background-process-message';

export function BackgroundProcessNeedsYouActions({
  afterTryAgain,
}: {
  afterTryAgain?: () => void;
}) {
  usePageSaysBackgroundProcessNeedsYou();
  return (
    <>
      <Button
        onClick={() => {
          tryBackgroundProcessAgain();
          afterTryAgain?.();
        }}
      >
        <Trans>Try again</Trans>
      </Button>
      <Button variant="outline-mono" onClick={reportBackgroundProcessProblem}>
        <Trans>Report a problem</Trans>
      </Button>
    </>
  );
}
