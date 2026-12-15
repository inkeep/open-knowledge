import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  SlidePreviewCommandSchema,
  type SlidePreviewDiagnostic,
  SlidePreviewError,
  type SlidePreviewSession,
  SlidePreviewSessionSchema,
  type SlidePreviewState,
  SlidePreviewStateSchema,
  slidePreviewStateError,
} from '@inkeep/openknowledge-core/slides-preview';
import { Trans, useLingui } from '@lingui/react/macro';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { use, useEffect, useRef, useState } from 'react';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import { DEVICE_PLUGINS_SECTION } from '@/cloud-web/settings-sections';
import { useCommentDocumentId } from '@/comments/document-id';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { onServerRestartSucceeded } from '@/lib/restart-collab-server';
import { useSetting } from '@/settings/root/use-setting';
import { OutdatedServerRestart } from './OutdatedServerRestart';
import { SlidevPluginInstallStatus, useSlidevPluginStatus } from './slidev-plugin';
import { UserText } from './UserText';
import { useSlidePreviewCopy } from './use-slide-preview-copy';

function viewerId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

type PreviewResult =
  | { kind: 'shown'; session: SlidePreviewSession; state: SlidePreviewState }
  | { kind: 'refused'; diagnostic: SlidePreviewDiagnostic };

function editCannotFix(error: unknown): boolean {
  return (
    error instanceof SlidePreviewError &&
    (error.diagnostic.code === 'access' ||
      error.diagnostic.code === 'toolchain' ||
      error.diagnostic.code === 'outdated')
  );
}

function imageChangeCanClear(error: unknown): error is SlidePreviewError {
  return error instanceof SlidePreviewError && error.diagnostic.clearedBy === 'image';
}

async function previewRequest(body: object, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted || !window.okDesktop?.slides?.preview)
    throw new SlidePreviewError({ code: 'runtime' }, false);
  const result = await window.okDesktop.slides.preview(SlidePreviewCommandSchema.parse(body));
  if (!result.ok) throw new SlidePreviewError(result.diagnostic, result.retryable);
  if (result.kind === 'session') return result.session;
  if (result.kind === 'state') return result.state;
  return {};
}

async function readPreview(
  documentId: string,
  viewerId: string,
  signal: AbortSignal,
): Promise<PreviewResult> {
  try {
    const session = SlidePreviewSessionSchema.parse(
      await previewRequest({ operation: 'open', documentId, viewerId }, signal),
    );
    const url = new URL(session.previewUrl);
    if (url.origin === location.origin || url.username || url.password || url.search || url.hash)
      throw new Error('Invalid isolated preview URL');
    const state = SlidePreviewStateSchema.parse(
      await previewRequest({ operation: 'state', leaseId: session.leaseId }, signal),
    );
    if (state.status === 'failed' || state.status === 'rejected')
      throw slidePreviewStateError(state);
    return { kind: 'shown', session, state };
  } catch (error) {
    if (imageChangeCanClear(error)) return { kind: 'refused', diagnostic: error.diagnostic };
    throw error;
  }
}

export function SlidePreview({
  provider,
  visible,
}: {
  provider: HocuspocusProvider;
  visible: boolean;
}) {
  const documentId = useCommentDocumentId(provider);
  const { t } = useLingui();
  const copy = useSlidePreviewCopy(provider);
  const queryClient = useQueryClient();
  const [documentVisible, setDocumentVisible] = useState(
    () => document.visibilityState !== 'hidden',
  );
  const [lease, setLease] = useState<{ id: string; documentId: string } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const pane = useRef<HTMLElement>(null);
  const pluginEnabled = useSetting('slides.enabled').answeredEntry?.value === true;
  const openSettingsPage = use(SettingsPageOpenerContext);
  function openSlidevSettings() {
    const request = {
      kind: 'command',
      command: 'open-settings',
      section: DEVICE_PLUGINS_SECTION.id,
    } as const;
    if (openSettingsPage !== null) void openSettingsPage(request.section);
    else void windowBridge().menu.dispatch(request);
  }
  const active = visible && documentVisible && pluginEnabled;
  useEffect(() => {
    const update = () => setDocumentVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    if (!active || documentId === null) {
      setLease(null);
      return;
    }
    const id = viewerId();
    setLease({ id, documentId });
    return () => {
      if (frame.current) frame.current.src = 'about:blank';
      setLease(null);
      void previewRequest({ operation: 'release', leaseId: id }).catch(() => undefined);
    };
  }, [documentId, active]);
  const queryKey = ['slide-preview', documentId, lease?.id];
  const query = useQuery<PreviewResult>({
    queryKey,
    enabled: active && lease?.documentId === documentId,
    retry: (count, error) =>
      count < 3 &&
      error instanceof SlidePreviewError &&
      error.retryable &&
      (error.diagnostic.code === 'runtime' || error.diagnostic.code === 'capacity'),
    retryDelay: (attempt) => 5000 * 2 ** attempt * (0.8 + Math.random() * 0.2),
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    refetchInterval: (current) =>
      current.state.status === 'error' || current.state.fetchFailureReason
        ? false
        : current.state.data?.kind === 'shown'
          ? current.state.data.session.heartbeatMs
          : 2000,
    queryFn:
      lease === null ? skipToken : ({ signal }) => readPreview(lease.documentId, lease.id, signal),
  });
  const failure = query.error ?? query.failureReason;
  const shown = query.data?.kind === 'shown' ? query.data : undefined;
  const refusal = query.data?.kind === 'refused' ? query.data.diagnostic : undefined;
  useEffect(() => {
    if (!active) return;
    const text = provider.document.getText('source');
    let revision = 0;
    let pending: Promise<void> | undefined;
    let stopped = false;
    const retry = () => {
      const key = ['slide-preview', documentId, lease?.id];
      const state = queryClient.getQueryState<PreviewResult, Error>(key);
      if (editCannotFix(state?.error)) return;
      if (!pending && state?.status !== 'error' && state?.data?.kind !== 'refused') return;
      revision += 1;
      if (pending) return;
      pending = Promise.resolve()
        .then(async () => {
          while (!stopped) {
            const requested = revision;
            await queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
            if (editCannotFix(queryClient.getQueryState(key)?.error)) return;
            if (revision === requested) return;
          }
        })
        .finally(() => {
          pending = undefined;
        });
    };
    text.observe(retry);
    return () => {
      stopped = true;
      text.unobserve(retry);
    };
  }, [active, provider, queryClient, documentId, lease]);
  const ready =
    active && lease?.documentId === documentId && !failure && shown?.state.status === 'ready';
  const diagnostic =
    failure instanceof SlidePreviewError ? failure.diagnostic : failure ? undefined : refusal;
  const toolchainMissing = diagnostic?.code === 'toolchain';
  const restartBridge = diagnostic?.code === 'outdated' ? window.okDesktop : undefined;
  const restartOffered = restartBridge !== undefined;
  useEffect(() => {
    if (!restartOffered) return;
    return onServerRestartSucceeded(() => {
      const focused = document.activeElement;
      if (focused === document.body || pane.current?.contains(focused)) pane.current?.focus();
      void queryClient.resetQueries({
        queryKey: ['slide-preview', documentId, lease?.id],
        exact: true,
      });
    });
  }, [restartOffered, queryClient, documentId, lease]);
  const pluginState = useSlidevPluginStatus(toolchainMissing)?.state;
  const pluginWasMissing = useRef(false);
  useEffect(() => {
    if (!toolchainMissing || pluginState === undefined) return;
    if (pluginState !== 'ready') {
      pluginWasMissing.current = true;
      return;
    }
    if (!pluginWasMissing.current) return;
    pluginWasMissing.current = false;
    void queryClient.resetQueries({
      queryKey: ['slide-preview', documentId, lease?.id],
      exact: true,
    });
  }, [toolchainMissing, pluginState, queryClient, documentId, lease]);
  return (
    <section
      ref={pane}
      tabIndex={-1}
      aria-label={t`Slide preview`}
      data-slide-preview-status={ready ? undefined : ''}
      className="flex min-h-0 min-w-0 flex-col border-t max-md:overflow-y-auto md:min-h-80 md:border-s md:border-t-0"
    >
      <div className="border-b px-4 py-2 text-sm text-muted-foreground">
        <Trans>Slide preview</Trans>
      </div>
      {ready && shown?.state.stale && (
        <p aria-hidden className="px-4 py-2 text-sm text-muted-foreground">
          {copy.offline}
        </p>
      )}
      {ready && shown && (
        <iframe
          ref={frame}
          key={`${lease?.id}-${shown.state.runtimeId ?? ''}`}
          title={t`Slide preview`}
          src={shown.session.previewUrl}
          sandbox="allow-scripts allow-same-origin"
          allow="fullscreen 'none'"
          referrerPolicy="no-referrer"
          className="h-full min-h-0 w-full flex-1 border-0 md:min-h-80"
          data-testid="slide-preview-frame"
        />
      )}
      <div
        role="status"
        aria-live="polite"
        className={
          ready
            ? 'sr-only'
            : 'flex flex-1 items-center-safe justify-center gap-2 p-3 text-sm text-muted-foreground md:p-6'
        }
      >
        {ready && shown?.state.stale && copy.offline}
        {!ready &&
          (!pluginEnabled ? (
            <div className="flex flex-col gap-2">
              <p>
                <Trans>
                  Turn on the Slidev plugin in Settings to download Slidev for slide previews.
                </Trans>
              </p>
              <Button variant="outline" size="sm" onClick={openSlidevSettings}>
                <Trans>Open Slidev settings</Trans>
              </Button>
            </div>
          ) : failure || refusal ? (
            <div className="flex flex-col gap-2">
              {copy.unavailable}
              {failure && query.isFetching && (
                <span className="flex items-center gap-2">
                  <Spinner aria-hidden data-testid="slide-preview-retry" />
                  <Trans>Retrying</Trans>
                </span>
              )}
              {diagnostic && (
                <p>
                  {copy[diagnostic.code]}
                  {diagnostic.field && (
                    <>
                      {' '}
                      <span>—</span>{' '}
                      <UserText>
                        <code className="break-all">{diagnostic.field}</code>
                      </UserText>
                    </>
                  )}
                  {diagnostic.line && (
                    <>
                      {' '}
                      <span>—</span>{' '}
                      <span>
                        <Trans>
                          Line {diagnostic.line}, column {diagnostic.column ?? 1}
                        </Trans>
                      </span>
                    </>
                  )}
                </p>
              )}
              {restartBridge && (
                <OutdatedServerRestart
                  bridge={restartBridge}
                  buttonVariant="outline"
                  className="flex-col items-stretch gap-2 text-sm"
                />
              )}
              {toolchainMissing && <SlidevPluginInstallStatus announce={false} />}
              {toolchainMissing && (
                <Button variant="outline" size="sm" onClick={openSlidevSettings}>
                  <Trans>Open Slidev settings</Trans>
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  pane.current?.focus();
                  void queryClient.resetQueries({ queryKey, exact: true });
                }}
              >
                <Trans>Try again</Trans>
              </Button>
            </div>
          ) : (
            <>
              <Spinner aria-hidden />
              <span>
                <Trans>Loading preview</Trans>
              </span>
            </>
          ))}
      </div>
    </section>
  );
}
