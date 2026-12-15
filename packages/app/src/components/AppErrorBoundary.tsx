import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRightIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { OkBlobRunnerEasterEgg } from '@/components/blob-run/OkBlobRunnerEasterEgg';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { getShownBrain } from '@/lib/brain-scope';
import { useBugReport } from '@/lib/bug-report-capture';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { recallComponentStack, rememberComponentStack } from '@/lib/component-stack-registry';
import { recordAppShellCrashTrip } from '@/lib/tab-session-restore-suppression';

function AppErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  const { t } = useLingui();
  const bugReport = useBugReport();
  const retryRef = useRef<HTMLButtonElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const technicalMessage = error instanceof Error && error.message ? error.message : String(error);
  const staleChunk = isChunkLoadError(error);
  const { title, summary } = staleChunk
    ? chunkLoadCopy()
    : {
        title: t`Something went wrong`,
        summary: bridge
          ? t`This window hit an unexpected problem. Try again, or report it so we can fix it.`
          : t`This tab hit an unexpected problem. Try again.`,
      };

  useEffect(() => {
    retryRef.current?.focus();
  }, []);

  return (
    <div className="flex h-screen flex-col items-center justify-center gap-8 p-8 text-center">
      <OkBlobRunnerEasterEgg keyboard={false} />
      <div className="flex flex-col items-center gap-1">
        <div
          role="alert"
          aria-labelledby="app-error-title"
          data-slot="app-error-boundary"
          className="flex flex-col items-center gap-1"
        >
          <h1 id="app-error-title" className="text-2xl font-normal tracking-tighter text-balance">
            {title}
          </h1>
          <p className="max-w-sm text-sm break-words text-muted-foreground">{summary}</p>
        </div>
        {staleChunk ? null : (
          <Collapsible
            open={detailsOpen}
            onOpenChange={setDetailsOpen}
            className="mt-2 flex max-w-sm flex-col items-center"
          >
            <CollapsibleTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="group h-7 px-2 text-xs font-normal text-muted-foreground data-panel-open:text-foreground"
                />
              }
            >
              <ChevronRightIcon
                className="size-3.5 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
                aria-hidden="true"
              />
              {detailsOpen ? <Trans>Hide details</Trans> : <Trans>Show details</Trans>}
            </CollapsibleTrigger>
            <CollapsibleContent>
              <p className="mt-1 font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground select-text">
                {technicalMessage}
              </p>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
      <div className="mt-1 flex gap-2">
        {staleChunk ? (
          <Button ref={retryRef} variant="default" onClick={() => window.location.reload()}>
            <Trans>Reload</Trans>
          </Button>
        ) : (
          <Button ref={retryRef} variant="default" onClick={() => resetErrorBoundary()}>
            <Trans>Try again</Trans>
          </Button>
        )}
        {bridge ? (
          <Button variant="ghost-mono" onClick={() => bugReport.start({ launcherBorne: false })}>
            <Trans>Report this error</Trans>
          </Button>
        ) : null}
      </div>
      {bridge ? (
        <CrashReportingBoundary>
          <ReportBugDialog
            capture={bugReport.capture}
            onClose={bugReport.close}
            systemWide={getShownBrain() === null}
            crashContext={{
              source: 'app shell',
              errorMessage: technicalMessage,
              componentStack: recallComponentStack(error),
            }}
          />
        </CrashReportingBoundary>
      ) : null}
    </div>
  );
}

export function AppErrorBoundary({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary
      FallbackComponent={AppErrorFallback}
      onError={(error, info) => {
        rememberComponentStack(error, info.componentStack);
        recordAppShellCrashTrip(error);
        console.error(
          '[AppErrorBoundary] app-shell render crash',
          error,
          info.componentStack ?? '',
        );
      }}
    >
      {children}
    </ErrorBoundary>
  );
}

export function CrashReportingBoundary({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary
      fallback={null}
      onError={(error) => {
        console.error('[CrashReportingBoundary] crash-reporting UI render crash', error);
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
