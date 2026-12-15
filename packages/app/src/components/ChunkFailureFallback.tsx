import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Button } from '@/components/ui/base-button';
import { useOfflineWithoutServer } from '@/hooks/use-offline-without-server';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { cn } from '@/lib/utils';

export function ChunkFailureFallback({
  fallback,
  resetKeys,
  children,
}: {
  fallback: ReactNode;
  resetKeys?: unknown[];
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      resetKeys={resetKeys}
      fallbackRender={({ error }) => {
        if (!isChunkLoadError(error)) throw error;
        return fallback;
      }}
    >
      {children}
    </ErrorBoundary>
  );
}

export function useChunkLoadFailureCopy(): { title: string; hint: string } {
  const { t } = useLingui();
  const offline = useOfflineWithoutServer();
  return {
    title: chunkLoadCopy().title,
    hint: offline
      ? t`You appear to be offline. Check your connection and try again.`
      : t`The connection may have dropped, or a newer version of OpenKnowledge may have been deployed since this tab opened.`,
  };
}

export function ChunkLoadFailureNote({ className }: { className?: string }) {
  const { t } = useLingui();
  const { title, hint } = useChunkLoadFailureCopy();
  return (
    <div role="alert" className={cn('text-xs text-destructive', className)}>
      <p>{title}</p>
      <p className="mt-1 text-muted-foreground">{hint}</p>
      <Button size="sm" variant="outline" className="mt-2" onClick={() => window.location.reload()}>
        {t`Reload`}
      </Button>
    </div>
  );
}
