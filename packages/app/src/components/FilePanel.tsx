import { useLingui } from '@lingui/react/macro';
import { type ReactNode, Suspense } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { ChunkLoadFailureNote } from '@/components/ChunkFailureFallback';
import { TimelineLoadingRows } from '@/components/TimelineLoadingRows';
import { PanelHeader, PanelTitle } from '@/components/ui/panel';
import { useDeferredAnnouncement } from '@/hooks/use-deferred-announcement';
import { useOfflineWithoutServer } from '@/hooks/use-offline-without-server';
import { isCloudHost, isDesktopPage } from '@/lib/brain-capabilities';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { createConnectivityRetry } from '@/lib/connectivity-retry';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { readServerInfo } from '@/lib/server-info-read';
import {
  beginServerExchange,
  browserReportsOffline,
  noteServerLost,
  offlineWithoutServer,
  subscribeOfflineWithoutServer,
} from '@/lib/server-reachability';

function serverMayAnswer(): Promise<void> {
  if (!offlineWithoutServer()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = subscribeOfflineWithoutServer(() => {
      if (offlineWithoutServer()) return;
      stop();
      resolve();
    });
  });
}

async function canResumeTimelineOnReconnect(): Promise<boolean> {
  if (!browserReportsOffline() || isDesktopPage() || !isCloudHost()) return false;
  if (offlineWithoutServer()) return true;

  const { offlineReportsAtStart } = beginServerExchange();
  const read = await readServerInfo('');
  if (
    read.outcome !== 'unavailable' ||
    read.problem.event !== 'ok-server-info-unavailable' ||
    read.problem.reason !== 'network'
  ) {
    return false;
  }
  if (
    browserReportsOffline() &&
    offlineReportsAtStart === beginServerExchange().offlineReportsAtStart
  ) {
    noteServerLost();
  }
  return true;
}

const LazyFileTimeline = lazyWithPreload(async () => {
  let waitedForReconnect = false;
  let retriedAfterReconnect = false;
  for (;;) {
    waitedForReconnect ||= offlineWithoutServer();
    await serverMayAnswer();
    try {
      const mod = await import('@/components/FileTimeline');
      return { default: mod.FileTimeline };
    } catch (error) {
      if (!isChunkLoadError(error)) throw error;
      if (await canResumeTimelineOnReconnect()) continue;
      if (
        waitedForReconnect &&
        !retriedAfterReconnect &&
        !browserReportsOffline() &&
        !isDesktopPage() &&
        isCloudHost()
      ) {
        retriedAfterReconnect = true;
        const { promise, resolve } = Promise.withResolvers<void>();
        const retry = createConnectivityRetry(resolve);
        retry.failed();
        await promise;
        retry.dispose();
        continue;
      }

      console.error('[file-timeline] the file Timeline failed to load', {
        name: error instanceof Error ? error.name : typeof error,
        offline: offlineWithoutServer(),
        browserReportsOffline: browserReportsOffline(),
        waitedForReconnect,
      });
      throw error;
    }
  }
});

interface FilePanelProps {
  readonly path: string;
  readonly isCollapsed: boolean;
  readonly onDestinationComplete?: (target?: HTMLElement) => void;
}

function FileTimelineFrame({ children }: { children: ReactNode }) {
  const { t } = useLingui();
  return (
    <div className="flex h-full flex-col">
      <PanelHeader>
        <PanelTitle>{t`Timeline`}</PanelTitle>
      </PanelHeader>
      {children}
    </div>
  );
}

function FileTimelineOffline() {
  const { t } = useLingui();
  const announced = useDeferredAnnouncement(0);

  return (
    <div role="status" aria-live="polite" className="px-4 py-3 text-xs text-destructive">
      {announced ? t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE) : null}
    </div>
  );
}

function FileTimelineLoading({ onScreen }: { onScreen: boolean }) {
  const offline = useOfflineWithoutServer();
  return (
    <FileTimelineFrame>
      {!onScreen ? null : offline ? <FileTimelineOffline /> : <TimelineLoadingRows />}
    </FileTimelineFrame>
  );
}

function FileTimelineLoadFailure() {
  return (
    <FileTimelineFrame>
      <ChunkLoadFailureNote className="px-4 py-3" />
    </FileTimelineFrame>
  );
}

export function FilePanel({ path, isCollapsed, onDestinationComplete }: FilePanelProps) {
  return (
    <div className="min-h-0 flex-1">
      <ErrorBoundary
        fallbackRender={({ error }) => {
          if (!isChunkLoadError(error)) throw error;
          return <FileTimelineLoadFailure />;
        }}
      >
        <Suspense fallback={<FileTimelineLoading onScreen={!isCollapsed} />}>
          <LazyFileTimeline
            path={path}
            onScreen={!isCollapsed}
            {...(onDestinationComplete === undefined
              ? {}
              : { onPreviewShown: onDestinationComplete })}
          />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
