import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, Suspense, useLayoutEffect, useRef } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { FAILURE_POLICY } from '@/lib/diff-presentation/failure-policy';
import {
  type FailureReason,
  failureDiagnostic,
  type PreparedSourceDiff,
} from '@/lib/diff-presentation/protocol';
import type { PresentationBody } from '@/lib/diff-presentation/use-diff-presentation';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { RenderedDiffView } from './RenderedDiffView';
import { Button } from './ui/base-button';
import { Spinner } from './ui/spinner';

const SourceDiff = lazyWithPreload(async () => {
  const module = await import('./ActivityPanelDiffView');
  return { default: module.ActivityPanelDiffView };
});

function LoadingDiff() {
  return (
    <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
      <Spinner aria-hidden="true" className="size-3" />
      <Trans>Loading diff</Trans>
    </div>
  );
}

function DiffAnnouncement({
  announce,
  message,
}: {
  announce: (message: string) => void;
  message: string;
}) {
  useLayoutEffect(() => {
    announce(message);
  }, [announce, message]);
  return null;
}

function SourceLoadFailure({
  error,
  announce,
}: FallbackProps & {
  announce: (message: string) => void;
}) {
  const { t } = useLingui();
  const copy = isChunkLoadError(error) ? chunkLoadCopy() : null;
  return (
    <div role="alert" className="px-4 py-3 text-xs text-destructive">
      <DiffAnnouncement announce={announce} message="" />
      <p>{copy?.title ?? t`Comparison could not be prepared.`}</p>
      {copy && <p className="mt-1 text-muted-foreground">{copy.summary}</p>}
      {copy && (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => window.location.reload()}
        >
          <Trans>Reload</Trans>
        </Button>
      )}
    </div>
  );
}

export function DiffPresentationBody({
  body,
  documentPath,
  fallbackReason,
  reportSourceRenderFailure,
  retry,
  retryReason,
  statusNotice,
  unchangedLabel,
}: {
  body: PresentationBody;
  documentPath: string;
  fallbackReason: FailureReason | null;
  reportSourceRenderFailure: (diff: PreparedSourceDiff) => void;
  retry: () => void;
  retryReason: FailureReason | null;
  statusNotice?: ReactNode;
  unchangedLabel?: ReactNode;
}) {
  const { t } = useLingui();
  const policy = fallbackReason === null ? null : FAILURE_POLICY[fallbackReason];
  const retryPolicy = retryReason === null ? null : FAILURE_POLICY[retryReason];
  const sourceNotices = {
    unavailable: t`Comparison could not be prepared. Showing source.`,
    timeout: t`Comparison timed out. Showing source.`,
    limit: t`Comparison exceeds the display limit. Showing source.`,
  } satisfies Record<Exclude<(typeof FAILURE_POLICY)[FailureReason]['notice'], 'load'>, string>;
  const rawNotices = {
    unavailable: t`Comparison could not be prepared. Showing snapshot excerpts. Some content and changes may be omitted.`,
    timeout: t`Comparison timed out. Showing snapshot excerpts. Some content and changes may be omitted.`,
    limit: t`Comparison exceeds the display limit. Showing snapshot excerpts. Some content and changes may be omitted.`,
    load: t`Couldn't load part of the app. Showing snapshot excerpts. Some content and changes may be omitted.`,
  } satisfies Record<(typeof FAILURE_POLICY)[FailureReason]['notice'], string>;
  function sourceNotice(reason: FailureReason) {
    const failure = FAILURE_POLICY[reason];
    if (!failure.sourceFallback) throw new Error(`Unexpected Source fallback reason: ${reason}`);
    return sourceNotices[failure.notice];
  }
  function rawNotice(reason: FailureReason | null) {
    if (reason === null) throw new Error('Snapshot excerpts require a failure reason');
    return rawNotices[FAILURE_POLICY[reason].notice];
  }
  const sourceFallback = body.status === 'source' && fallbackReason !== null;
  const mixedCeiling =
    body.status === 'raw' && fallbackReason === 'ceiling' && retryReason !== null;
  const message =
    body.status === 'loading'
      ? t`Loading diff`
      : mixedCeiling
        ? retryPolicy?.notice === 'timeout'
          ? t`Rendered comparison timed out. Source comparison exceeds the display limit. Showing snapshot excerpts. Some content and changes may be omitted.`
          : t`Rendered comparison could not be prepared. Source comparison exceeds the display limit. Showing snapshot excerpts. Some content and changes may be omitted.`
        : sourceFallback
          ? sourceNotice(fallbackReason)
          : body.status === 'raw'
            ? rawNotice(fallbackReason)
            : body.status === 'rendered'
              ? t`Rendered comparison ready.`
              : body.status === 'source'
                ? t`Source comparison ready.`
                : '';
  const announcement = useRef<HTMLSpanElement>(null);
  function announce(message: string) {
    if (announcement.current) announcement.current.textContent = message;
  }
  const canRetry = (sourceFallback || body.status === 'raw') && retryReason !== null;
  const canReload = policy?.reload ?? false;
  const fallbackNotice = (sourceFallback || body.status === 'raw') && (
    <div className="px-4 py-2 text-xs text-muted-foreground">
      <p>{message}</p>
      {policy?.notice === 'load' && <p className="mt-1">{chunkLoadCopy().summary}</p>}
      {(canRetry || canReload) && (
        <div className="mt-2 flex gap-2">
          {canRetry && (
            <Button size="sm" variant="outline" onClick={retry}>
              <Trans>Try again</Trans>
            </Button>
          )}
          {canReload && (
            <Button size="sm" variant="ghost" onClick={() => window.location.reload()}>
              <Trans>Reload</Trans>
            </Button>
          )}
        </div>
      )}
    </div>
  );
  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true">
        {statusNotice}
        <p
          className={
            body.status === 'loading'
              ? 'flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground'
              : 'sr-only'
          }
        >
          {body.status === 'loading' && <Spinner aria-hidden="true" className="size-3" />}
          <span ref={announcement} />
        </p>
      </div>
      {body.status !== 'source' && <DiffAnnouncement announce={announce} message={message} />}
      {body.status === 'raw' && fallbackNotice}
      {body.status === 'rendered' && (
        <RenderedDiffView diff={body.diff} documentPath={documentPath} />
      )}
      {body.status === 'source' && (
        <ErrorBoundary
          fallbackRender={(props) => <SourceLoadFailure {...props} announce={announce} />}
          resetKeys={[body.diff]}
          onError={(error) =>
            console.error('[diff-presentation] Source view failed to load', {
              diagnostic: failureDiagnostic('source', error),
            })
          }
        >
          {fallbackNotice}
          <Suspense
            fallback={
              <>
                <DiffAnnouncement announce={announce} message={t`Loading diff`} />
                <LoadingDiff />
              </>
            }
          >
            <DiffAnnouncement announce={announce} message={message} />
            <SourceDiff
              diff={body.diff}
              onRenderFailure={() => reportSourceRenderFailure(body.diff)}
              unchangedLabel={unchangedLabel}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {body.status === 'raw' && (
        <>
          {body.nearFirstChange && (
            <p className="px-4 text-xs text-muted-foreground">
              <Trans>Snapshot excerpts begin near the first change.</Trans>
            </p>
          )}
          {body.truncated && (
            <p className="px-4 text-xs text-muted-foreground">
              <Trans>Preview truncated.</Trans>
            </p>
          )}
          <h3 className="px-4 pt-3 text-xs font-medium">
            <Trans>Before</Trans>
          </h3>
          <pre className="whitespace-pre-wrap px-4 py-3 font-mono text-xs">{body.before}</pre>
          <h3 className="px-4 pt-3 text-xs font-medium">
            <Trans>After</Trans>
          </h3>
          <pre className="whitespace-pre-wrap px-4 py-3 font-mono text-xs">{body.after}</pre>
        </>
      )}
    </>
  );
}
