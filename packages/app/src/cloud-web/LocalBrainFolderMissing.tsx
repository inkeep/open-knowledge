import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { FolderSearchIcon } from 'lucide-react';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { cn } from '@/lib/utils';
import { isPlainActivation } from './brain-switch';
import type { FolderMissingInputs } from './local-brain-page-inputs';
import { ShellPageState } from './ShellPageState';
import { usePresentedRoute } from './use-shell-location';

export function LocalBrainFolderMissing({
  brainName,
  folder,
  findFolder,
  deleteAction,
  tryAgain,
  retryPending = false,
  goHome,
}: FolderMissingInputs) {
  const { brainPath } = usePresentedRoute();
  const [finding, setFinding] = useState(false);
  const [refused, setRefused] = useState(false);
  return (
    <ShellPageState
      icon={<FolderSearchIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      announcement="alert"
      unopened
      title={renderLocalizedMessage(msg({ message: "Couldn't find the folder for {brainName}" }), {
        brainName: renderEntityName(brainName),
      })}
      description={
        <>
          <p>
            <Trans>
              It was at{' '}
              <span dir="ltr" className="font-mono break-all">
                {folder}
              </span>
              .
            </Trans>
          </p>
          <p>
            <Trans>
              It may have been moved, renamed or deleted, or it may be on a drive or network share
              that isn't connected.
            </Trans>
          </p>
        </>
      }
    >
      <div className="flex flex-wrap justify-center gap-2">
        {findFolder === undefined ? null : (
          <Button
            // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and its border shows at rest too, so only an outline marks keyboard focus.
            className="forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
            disabled={finding}
            focusableWhenDisabled
            onClick={async () => {
              setRefused(false);
              setFinding(true);
              const answer = await findFolder().finally(() => setFinding(false));
              setRefused(answer === 'refused');
            }}
          >
            <Trans>Find folder</Trans>
          </Button>
        )}
        <Button
          variant={findFolder === undefined ? 'default' : 'outline-mono'}
          // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and its border shows at rest too, so only an outline marks keyboard focus.
          className="forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          disabled={retryPending}
          focusableWhenDisabled
          aria-busy={retryPending}
          onClick={tryAgain}
        >
          {retryPending ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
        </Button>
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
            goHome();
          }}
        >
          <Trans>Go to Home</Trans>
        </Link>
        {deleteAction}
      </div>
      {refused ? (
        <p role="alert" className="text-destructive wrap-anywhere">
          <Trans>
            That isn't {renderEntityName(brainName)}'s folder, so nothing was changed. Choose the
            folder {renderEntityName(brainName)} is in now.
          </Trans>
        </p>
      ) : null}
    </ShellPageState>
  );
}
