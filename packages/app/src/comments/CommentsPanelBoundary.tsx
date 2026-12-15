import { Trans } from '@lingui/react/macro';
import { type ReactNode, useId } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { Button } from '@/components/ui/base-button';
import { Panel, PanelBody, PanelError, PanelHeader, PanelTitle } from '@/components/ui/panel';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { useCommentsPanelState } from './machines/panel-readiness';

function CommentsPanelFailure({ error, resetErrorBoundary }: FallbackProps) {
  const titleId = useId();
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;
  const chunk = isChunkLoadError(error);
  const state = useCommentsPanelState({ kind: 'failed', on: 'panel-code' });
  return (
    <Panel aria-labelledby={titleId} tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      <PanelBody className="flex flex-col items-start gap-2">
        <PanelError role="alert">
          {offline ? (
            <Trans>
              Comments could not load because this device is offline. Try again once it is back
              online.
            </Trans>
          ) : chunk ? (
            <Trans>
              Comments could not load. The connection may have dropped, or a newer version of
              OpenKnowledge may have been deployed since this tab opened.
            </Trans>
          ) : (
            <Trans>Comments could not be loaded.</Trans>
          )}
        </PanelError>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={resetErrorBoundary}>
            <Trans>Try again</Trans>
          </Button>
          {chunk && !offline && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => window.location.reload()}
            >
              <Trans>Reload</Trans>
            </Button>
          )}
        </div>
      </PanelBody>
    </Panel>
  );
}

export function CommentsPanelBoundary({
  children,
  onRetry,
}: {
  children: ReactNode;
  onRetry?: () => void;
}) {
  return (
    <ErrorBoundary
      fallbackRender={(props) => <CommentsPanelFailure {...props} />}
      onReset={onRetry}
      onError={(error) => {
        console.error('[comments] the Comments panel failed to load', {
          name: error instanceof Error ? error.name : typeof error,
          offline: typeof navigator !== 'undefined' && !navigator.onLine,
        });
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
