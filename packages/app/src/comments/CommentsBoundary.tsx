import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';

export function CommentsBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      fallbackRender={({ error }) => (
        <p role="alert" className="p-3 text-sm text-destructive">
          {isChunkLoadError(error) ? (
            chunkLoadCopy().summary
          ) : (
            <Trans>Comments could not be loaded.</Trans>
          )}
        </p>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
