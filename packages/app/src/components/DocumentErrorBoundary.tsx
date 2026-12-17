import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  isDocumentOverOpenByteLimit,
} from '@inkeep/openknowledge-core/constants/document-open';
import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { AppUpdateAction } from '@/components/AppUpdateRequiredBanner';
import { AssetPreview } from '@/components/AssetPreview';
import { OkBlobRunnerEasterEgg } from '@/components/blob-run/OkBlobRunnerEasterEgg';
import { EntityName } from '@/components/entity-name';
import { ReadOnlyLargePage } from '@/components/LargeFileEditorState';
import type { Announce } from '@/components/LiveAnnouncement';
import { OkBlob } from '@/components/OkBlob';
import { useOptionalPageList } from '@/components/PageListContext';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/base-empty';
import {
  ClientOutdatedError,
  DocumentNotFoundError,
  SyncCapacityError,
  SyncNotTextError,
  SyncPageOpenError,
  SyncPageSizeError,
} from '@/editor/document-refusals';
import { MountAbortError } from '@/editor/mount-promise';
import {
  BridgeSetupError,
  type CollaborationError,
  invalidateSyncPromise,
  isRefusedOpenAttempting,
  PreSyncDisconnectError,
  retryRefusedOpenNow,
  ServerCapabilityMismatchError,
  SyncAccessError,
  SyncBrainOpenFailedError,
  SyncTimeoutError,
  watchRefusedOpenAttempts,
  whenRefusalClears,
} from '@/editor/sync-promise';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { useBugReport } from '@/lib/bug-report-capture';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { recallComponentStack, rememberComponentStack } from '@/lib/component-stack-registry';
import {
  type ConnectivityBackoff,
  createConnectivityRetry,
  newConnectivityBackoff,
} from '@/lib/connectivity-retry';
import { pageTitleOf } from '@/lib/listed-entry';
import { restartCollabServer, showServerRestartFailure } from '@/lib/restart-collab-server';

interface ErrorCopy {
  title: string;
  summary: React.ReactNode;
  staleChunk?: boolean;
  appUpdate?: boolean;
}

const BACK_NAV_RESET_SENTINEL = '__back-nav__' as const;
const RECOVERY_RESET_SENTINEL = '__recovery-ready__' as const;

export function errorPath(error: unknown): string | null {
  if (
    error instanceof SyncAccessError ||
    error instanceof SyncPageOpenError ||
    error instanceof SyncBrainOpenFailedError ||
    error instanceof SyncCapacityError ||
    error instanceof SyncPageSizeError ||
    error instanceof SyncNotTextError ||
    error instanceof ClientOutdatedError ||
    error instanceof SyncTimeoutError ||
    error instanceof PreSyncDisconnectError ||
    error instanceof DocumentNotFoundError ||
    error instanceof BridgeSetupError ||
    error instanceof ServerCapabilityMismatchError ||
    error instanceof MountAbortError
  ) {
    return error.documentPath;
  }
  return null;
}

export function isServerReachError(error: unknown): boolean {
  return error instanceof SyncTimeoutError || error instanceof PreSyncDisconnectError;
}

function isCloudConnectivityError(error: unknown): boolean {
  return (
    isCloudBrain() &&
    (isServerReachError(error) || (isCloudNetworkError(error) && !isChunkLoadError(error)))
  );
}

function browserReportsOffline(): boolean {
  return navigator.onLine === false;
}

function savedCopyCouldNotBeUsed(error: unknown): boolean {
  return (
    (error instanceof SyncTimeoutError || error instanceof PreSyncDisconnectError) &&
    error.savedCopy === 'unusable'
  );
}

function capacityCopy(): ErrorCopy & { summary: string } {
  return {
    title: t`Brain is at capacity`,
    summary: t`The document will reopen automatically.`,
  };
}

export function errorCopy(error: unknown): ErrorCopy {
  if (isCloudConnectivityError(error)) {
    return {
      title: browserReportsOffline()
        ? t`Can't open document while offline`
        : t`Can't reach the cloud`,
      summary: savedCopyCouldNotBeUsed(error)
        ? t`The copy saved on this device couldn't be opened. This document opens automatically when you reconnect.`
        : t`This document isn't saved on this device yet. It opens automatically when you reconnect.`,
    };
  }
  if (error instanceof SyncTimeoutError) {
    const name = <EntityName>{error.documentPath}</EntityName>;
    return {
      title: t`Couldn't load document`,
      summary: <Trans>{name} took too long. Check your connection.</Trans>,
    };
  }
  if (error instanceof PreSyncDisconnectError) {
    const name = <EntityName>{error.documentPath}</EntityName>;
    return {
      title: t`Connection dropped`,
      summary: <Trans>Lost connection to {name}.</Trans>,
    };
  }
  if (error instanceof SyncPageSizeError) {
    const limit = formatLocalizedFileSize(DOCUMENT_OPEN_BYTE_LIMIT);
    return {
      title: t`File too large to open`,
      summary: t`This cloud page exceeds the ${limit} open limit. Ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version.`,
    };
  }
  if (error instanceof SyncCapacityError) return capacityCopy();
  if (error instanceof SyncPageOpenError) {
    return {
      title: t`Couldn't open document`,
      summary: t`The server couldn't open this page.`,
    };
  }
  if (error instanceof SyncBrainOpenFailedError) {
    return {
      title: t`Couldn't open document`,
      summary: t`This brain couldn't finish opening, so this page can't be opened.`,
    };
  }
  if (error instanceof SyncAccessError) {
    return {
      title: t`Couldn't open document`,
      summary: t`Access was refused. Check your sign-in and brain permissions.`,
    };
  }
  if (error instanceof ClientOutdatedError) {
    if (typeof window !== 'undefined' && window.okDesktop !== undefined) {
      return {
        title: t`Update required`,
        summary:
          window.okDesktop.config?.updateEligibility === 'self-managed'
            ? t`Rebuild from newer source and reopen the app`
            : t`This version of OpenKnowledge Desktop can't open this document. Update the app to keep working.`,
        appUpdate: true,
      };
    }
    return {
      title: t`Update required`,
      summary: t`This page is out of date and can't open this document. Reload to update it.`,
      staleChunk: true,
    };
  }
  if (error instanceof DocumentNotFoundError) {
    const name = <EntityName>{error.documentPath}</EntityName>;
    return {
      title: t`Document not found`,
      summary: <Trans>{name} doesn't exist.</Trans>,
    };
  }
  if (error instanceof BridgeSetupError) {
    const name = <EntityName>{error.documentPath}</EntityName>;
    return {
      title: t`Couldn't open document`,
      summary: <Trans>Something went wrong opening {name}.</Trans>,
    };
  }
  if (error instanceof ServerCapabilityMismatchError) {
    return {
      title: t`Server can't open documents`,
      summary: t`This brain's running server doesn't support live editing. Restart OpenKnowledge to fix.`,
    };
  }
  if (error instanceof MountAbortError) {
    const name = <EntityName>{error.documentPath}</EntityName>;
    return {
      title: t`Cancelled`,
      summary: <Trans>You cancelled loading {name}.</Trans>,
    };
  }
  if (isChunkLoadError(error)) return { ...chunkLoadCopy(), staleChunk: true };
  const message =
    error instanceof Error && error.message ? error.message : t`An unexpected error occurred.`;
  return {
    title: t`Unknown error`,
    summary: message,
  };
}

function focusIsUnheld(): boolean {
  const held = document.activeElement;
  return held === null || held === document.body;
}

interface DocumentErrorFallbackProps extends FallbackProps {
  activePath: string;
  backoff: ConnectivityBackoff;
  onRecycle: (documentPath: string) => void | Promise<void>;
  previousPath?: string;
  onNavigateBack?: (previousPath: string) => void;
  canClaimFocus: boolean;
  finishOpeningFocus?: () => boolean;
  announce?: Announce;
  onLeave?: (heldFocus: boolean) => void;
}

function DocumentErrorFallback({ announce, onLeave, ...props }: DocumentErrorFallbackProps) {
  const [retryError, setRetryError] = useState<unknown>();
  const error = retryError ?? props.error;
  if (error instanceof SyncCapacityError)
    return (
      <CapacityWait
        error={error}
        canClaimFocus={props.canClaimFocus}
        announce={announce}
        onLeave={onLeave}
        onRecovered={() => props.resetErrorBoundary(RECOVERY_RESET_SENTINEL)}
      />
    );
  return <DocumentErrorCard {...props} error={error} onRetryFailed={setRetryError} />;
}

interface DocumentErrorCardProps extends Omit<DocumentErrorFallbackProps, 'announce' | 'onLeave'> {
  onRetryFailed: (failure: unknown) => void;
}

function DocumentErrorCard({
  error,
  resetErrorBoundary,
  activePath,
  backoff,
  onRecycle,
  previousPath,
  onNavigateBack,
  canClaimFocus,
  finishOpeningFocus,
  onRetryFailed,
}: DocumentErrorCardProps) {
  const { title, summary, staleChunk, appUpdate } = errorCopy(error);
  const canGoBack = !!previousPath && !!onNavigateBack;
  const retryRef = useRef<HTMLButtonElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const bugReport = useBugReport();
  const [restarting, setRestarting] = useState(false);
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const restartBridge =
    bridge && brainCapabilities().restartServer && isServerReachError(error) ? bridge : null;
  const recycleForRecovery = useEffectEvent(() => onRecycle(activePath));
  const finishOpening = useEffectEvent(() => finishOpeningFocus?.() ?? false);

  useEffect(() => {
    const openingRowStillFocused = finishOpening();
    if (canClaimFocus && (focusIsUnheld() || (!appUpdate && openingRowStillFocused))) {
      (appUpdate ? alertRef.current : retryRef.current)?.focus();
    }
  }, [appUpdate, canClaimFocus]);

  useEffect(() => {
    if (!isServerReachError(error) && !isCloudConnectivityError(error)) return;
    let disposed = false;
    const failed = (failure: unknown) => {
      if (disposed) return;
      if (isServerReachError(failure) || isCloudConnectivityError(failure)) recovery.failed();
      else onRetryFailed(failure);
    };
    const ready = () => {
      if (!disposed) resetErrorBoundary(RECOVERY_RESET_SENTINEL);
    };
    const recovery = createConnectivityRetry(() => {
      try {
        const syncing = recycleForRecovery();
        if (syncing)
          void syncing.then(() => {
            if (disposed) return;
            recovery.succeeded();
            ready();
          }, failed);
        else ready();
      } catch (failure) {
        failed(failure);
      }
    }, backoff);
    recovery.failed();
    return () => {
      disposed = true;
      recovery.dispose();
    };
  }, [error, resetErrorBoundary, backoff, onRetryFailed]);

  return (
    <div
      ref={alertRef}
      role="alert"
      tabIndex={-1}
      aria-labelledby="document-error-title"
      data-slot="document-error-boundary"
      className="flex h-full flex-col items-center justify-center gap-8 p-8 text-center outline-none"
    >
      <OkBlobRunnerEasterEgg keyboard={isServerReachError(error)} />
      <div className="flex flex-col items-center gap-1">
        <h2
          id="document-error-title"
          className="text-2xl font-normal tracking-tighter text-balance"
        >
          {title}
        </h2>
        <p className="max-w-sm text-sm text-muted-foreground">{summary}</p>
      </div>
      <div className="mt-1 flex gap-2">
        {appUpdate && bridge ? (
          <AppUpdateAction bridge={bridge} size="default" primary />
        ) : staleChunk ? (
          <Button ref={retryRef} variant="default" onClick={() => window.location.reload()}>
            <Trans>Reload</Trans>
          </Button>
        ) : (
          <Button ref={retryRef} variant="default" onClick={resetErrorBoundary}>
            {error instanceof SyncPageSizeError ? (
              <Trans>Check again after the page is smaller</Trans>
            ) : (
              <Trans>Try again</Trans>
            )}
          </Button>
        )}
        {restartBridge ? (
          <Button
            variant="outline-mono"
            disabled={restarting}
            onClick={() => {
              setRestarting(true);
              restartCollabServer(restartBridge)
                .then((result) => {
                  if (!result.ok) showServerRestartFailure(result.message);
                })
                .catch(() => {})
                .finally(() => setRestarting(false));
            }}
          >
            <Trans>Restart server</Trans>
          </Button>
        ) : null}
        {bridge && !appUpdate && !isCloudConnectivityError(error) ? (
          <Button variant="ghost-mono" onClick={() => bugReport.start({ launcherBorne: false })}>
            <Trans>Report this error</Trans>
          </Button>
        ) : null}
        {canGoBack ? (
          <Button
            variant="ghost-mono"
            onClick={() => {
              if (!previousPath || !onNavigateBack) return;
              const erroredDoc = errorPath(error) ?? activePath;
              invalidateSyncPromise(erroredDoc);
              onNavigateBack(previousPath);
              resetErrorBoundary(BACK_NAV_RESET_SENTINEL);
            }}
          >
            <Trans>Go back</Trans>
          </Button>
        ) : null}
      </div>
      {bridge ? (
        <ReportBugDialog
          capture={bugReport.capture}
          onClose={bugReport.close}
          crashContext={{
            source: 'document view',
            documentPath: errorPath(error) ?? activePath,
            errorMessage: error instanceof Error && error.message ? error.message : String(error),
            componentStack: recallComponentStack(error),
          }}
        />
      ) : null}
    </div>
  );
}

interface CapacityWaitProps {
  error: SyncCapacityError;
  canClaimFocus: boolean;
  onRecovered: () => void;
  announce?: Announce;
  onLeave?: (heldFocus: boolean) => void;
}

function CapacityWait({ error, canClaimFocus, onRecovered, announce, onLeave }: CapacityWaitProps) {
  const { t } = useLingui();
  const { title, summary } = capacityCopy();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const retrying = useSyncExternalStore(
    (onAttemptsChange) => watchRefusedOpenAttempts(error, onAttemptsChange),
    () => isRefusedOpenAttempting(error),
  );
  const documentPath = error.documentPath;
  const announceWait = useEffectEvent(() => announce?.(summary));
  const recover = useEffectEvent((opened: boolean) => {
    if (opened) announce?.(t`Opened ${pageTitleOf(documentPath)}`);
    onRecovered();
  });
  useEffect(() => {
    let cleared = false;
    const stop = whenRefusalClears(error, (opened) => {
      cleared = true;
      recover(opened);
    });
    if (!cleared) announceWait();
    return stop;
  }, [error]);
  useEffect(() => {
    if (canClaimFocus && focusIsUnheld()) retryRef.current?.focus();
  }, [canClaimFocus]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    return () => onLeave?.(panel?.contains(document.activeElement) ?? false);
  }, [onLeave]);
  return (
    <Empty
      ref={panelRef}
      role="region"
      aria-labelledby={titleId}
      data-slot="document-capacity-wait"
      className="h-full gap-6 p-8"
    >
      <OkBlob size={80} variant="sleeping" />
      <EmptyHeader className="gap-1">
        <EmptyTitle render={<h2 id={titleId}>{title}</h2>} className="text-lg font-medium" />
        <EmptyDescription className="text-pretty">{summary}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          ref={retryRef}
          variant="default"
          className="aria-disabled:opacity-50"
          aria-disabled={retrying || undefined}
          onClick={() => retryRefusedOpenNow(error)}
        >
          {retrying ? <Trans>Retrying</Trans> : <Trans>Retry now</Trans>}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function showsPageReadOnly(error: unknown): error is SyncPageSizeError {
  return error instanceof SyncPageSizeError && brainCapabilities().oversizePages === 'read-only';
}

interface RefusedPageReadOnlyProps {
  documentPath: string;
  retriedRef: React.RefObject<{ documentPath: string; size: number } | null>;
  onRecycle: (documentPath: string) => void | Promise<void>;
  onRecovered: () => void;
  backNav?: { previousPath: string; onNavigateBack: (previousPath: string) => void };
}

function RefusedPageReadOnly({
  documentPath,
  retriedRef,
  onRecycle,
  onRecovered,
  backNav,
}: RefusedPageReadOnlyProps) {
  const listedSize = useOptionalPageList()?.pageMeta.get(documentPath)?.size;
  const reopen = useEffectEvent((size: number) => {
    const last = retriedRef.current;
    if (last?.documentPath === documentPath && last.size === size) return;
    retriedRef.current = { documentPath, size };
    const syncing = onRecycle(documentPath);
    if (syncing) void syncing.then(onRecovered, () => {});
    else onRecovered();
  });
  useEffect(() => {
    if (listedSize === undefined || isDocumentOverOpenByteLimit(listedSize)) return;
    reopen(listedSize);
  }, [listedSize]);
  return (
    <ReadOnlyLargePage
      documentPath={documentPath}
      limit={DOCUMENT_OPEN_BYTE_LIMIT}
      backNav={backNav}
    />
  );
}

interface DocumentErrorBoundaryProps {
  collaborationError?: CollaborationError;
  activePath: string;
  previousPath?: string;
  onNavigateBack?: (previousPath: string) => void;
  onRecycle: (documentPath: string) => void | Promise<void>;
  canClaimFocus?: boolean;
  finishOpeningFocus?: () => boolean;
  announce?: Announce;
  onFallbackLeave?: (heldFocus: boolean) => void;
  children: React.ReactNode;
}

export function DocumentErrorBoundary({
  collaborationError,
  activePath,
  previousPath,
  onNavigateBack,
  onRecycle,
  canClaimFocus = true,
  finishOpeningFocus,
  announce,
  onFallbackLeave,
  children,
}: DocumentErrorBoundaryProps) {
  const backoff = useRef({ ...newConnectivityBackoff(), documentPath: activePath });
  const pageLineRetryRef = useRef<{ documentPath: string; size: number } | null>(null);
  useEffect(() => {
    if (backoff.current.documentPath !== activePath) {
      Object.assign(backoff.current, newConnectivityBackoff(), { documentPath: activePath });
    }
  }, [activePath]);
  return (
    <ErrorBoundary
      fallbackRender={(props) => {
        if (props.error instanceof SyncNotTextError) {
          return <AssetPreview assetPath={props.error.documentPath} mediaKind={null} notText />;
        }
        if (showsPageReadOnly(props.error)) {
          return (
            <RefusedPageReadOnly
              documentPath={props.error.documentPath}
              retriedRef={pageLineRetryRef}
              onRecycle={onRecycle}
              onRecovered={() => props.resetErrorBoundary(RECOVERY_RESET_SENTINEL)}
              backNav={
                previousPath && onNavigateBack ? { previousPath, onNavigateBack } : undefined
              }
            />
          );
        }
        return (
          <DocumentErrorFallback
            {...props}
            backoff={backoff.current}
            onRecycle={onRecycle}
            activePath={activePath}
            previousPath={previousPath}
            onNavigateBack={onNavigateBack}
            canClaimFocus={canClaimFocus}
            finishOpeningFocus={finishOpeningFocus}
            announce={announce}
            onLeave={onFallbackLeave}
          />
        );
      }}
      resetKeys={[activePath, collaborationError]}
      onReset={(details) => {
        if (details.reason === 'imperative-api') {
          const isBackNav =
            Array.isArray(details.args) && details.args[0] === BACK_NAV_RESET_SENTINEL;
          if (isBackNav) {
            console.warn(`[DocumentErrorBoundary] back-nav reset (no recycle)`);
            return;
          }
          if (details.args[0] === RECOVERY_RESET_SENTINEL) return;
          const syncing = onRecycle(activePath);
          if (syncing) void syncing.catch(() => {});
          console.warn(`[DocumentErrorBoundary] retry recycled ${activePath}`);
        } else {
          console.warn(
            `[DocumentErrorBoundary] reset by key change (${details.prev?.[0]} → ${details.next?.[0]})`,
          );
        }
      }}
      onError={(error, info) => {
        const showsAssetOrReadOnly = error instanceof SyncNotTextError || showsPageReadOnly(error);
        if (showsAssetOrReadOnly || error instanceof SyncCapacityError) {
          finishOpeningFocus?.();
        }
        if (showsAssetOrReadOnly) return;
        rememberComponentStack(error, info.componentStack);
        console.error(
          `[DocumentErrorBoundary] rendered fallback for ${activePath}: ${errorCopy(error).title}`,
          error,
          info.componentStack ?? '',
        );
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
