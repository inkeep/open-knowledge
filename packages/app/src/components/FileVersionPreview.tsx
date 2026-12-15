import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { assetVersionHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { useLingui } from '@lingui/react/macro';
import { Download, RotateCcw, X } from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import {
  PreviewAudio,
  PreviewImage,
  PreviewVideo,
  UnreadableAsTextView,
  ViewAsTextButton,
} from '@/components/AssetPreview';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { MermaidFileViewer } from '@/components/MermaidFileViewer';
import { formatAbsoluteTime } from '@/components/timeline-time';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { PdfViewer } from '@/editor/components/Pdf';
import { useFocusKeptAfterRemoval } from '@/hooks/use-focus-kept-after-removal';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { attachmentHref, triggerDownload } from '@/lib/asset-download';
import {
  type AssetLinkSource,
  type AssetVersionLinkTarget,
  StoredVersionUnreadableError,
  useShownCloudBrainOnDesktop,
  useVersionLink,
} from '@/lib/asset-link';
import { loadAssetTextAt } from '@/lib/asset-text-client';
import { assertNeverAssetView, assetVersionViewOf, viewerExtensionOf } from '@/lib/asset-view';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { historyRefusalMessage } from '@/lib/history-refusal';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';

type PreviewFailure = 'offline' | 'unavailable';

type PreviewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly read: AssetVersion; readonly href: string }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'failed'; readonly failure: PreviewFailure };

const GONE_STATUSES: ReadonlySet<number> = new Set([403, 404, 410]);

function readRefusalOf(error: unknown): PreviewState {
  if (isCloudNetworkError(error)) return { kind: 'failed', failure: 'offline' };
  const { source, code } = classifyPublicApiError(error);
  if (source === 'api' && (code === 'NOT_FOUND' || code === 'FORBIDDEN'))
    return { kind: 'unreadable' };
  return { kind: 'failed', failure: 'unavailable' };
}

function linkedReadRefusalOf(error: Error): PreviewState {
  return error instanceof StoredVersionUnreadableError
    ? { kind: 'unreadable' }
    : readRefusalOf(error);
}

function VersionCard({ name }: { name: string }) {
  const { t } = useLingui();
  const extension = viewerExtensionOf(name);
  return (
    <div className="flex max-w-sm flex-col items-center gap-1 text-center">
      <div className="tracking-wide text-muted-foreground/80 text-2xs font-mono uppercase">
        {extension.length > 0 ? extension.toUpperCase() : t`File`}
      </div>
      <div className="max-w-full text-balance break-words tracking-tight font-normal text-2xl">
        {escapeNameForDisplay(name)}
      </div>
    </div>
  );
}

function VersionBody({
  read,
  href,
  link,
}: {
  read: AssetVersion;
  href: string;
  link: AssetLinkSource | null;
}) {
  const mediaSrc = link === null ? href : link.src;
  const { t } = useLingui();
  const [forceText, setForceText] = useState(false);
  const shownName = escapeNameForDisplay(read.name);
  const extension = viewerExtensionOf(read.name).toLowerCase();
  const view = assetVersionViewOf(read, forceText);
  const loadText = (signal: AbortSignal) => loadAssetTextAt(href, signal);
  const centered = (content: ReactNode) => (
    <div className="flex h-full min-h-0 items-center justify-center overflow-auto p-4">
      {content}
    </div>
  );
  const unavailable = (retry: () => void) => (
    <div className="flex flex-col items-center gap-3">
      <VersionCard name={read.name} />
      <Button variant="outline" size="sm" onClick={retry}>
        {t`Retry`}
      </Button>
    </div>
  );
  switch (view.kind) {
    case 'pdf':
      if (link?.failed)
        return centered(
          unavailable(() => {
            void link.retry();
          }),
        );
      return (
        <PdfViewer
          key={link?.attempt}
          url={mediaSrc}
          title={shownName}
          fileName={read.name}
          fillContainer
          onLinkLoaded={link?.loaded}
          onLinkFailed={link?.loadFailed}
        />
      );
    case 'text':
      return (
        <LazyTextViewer
          fileName={read.name}
          extension={extension}
          loadText={loadText}
          unreadable={(refusal) => (
            <UnreadableAsTextView
              refusal={refusal}
              fileName={read.name}
              remedy="download"
              card={<VersionCard name={read.name} />}
            />
          )}
        />
      );
    case 'mermaid':
      return <MermaidFileViewer fileName={read.name} extension={extension} loadText={loadText} />;
    case 'image':
      return centered(
        <PreviewImage
          src={mediaSrc}
          alt={shownName}
          readKey={href}
          unavailable={unavailable}
          link={link}
        />,
      );
    case 'video':
    case 'audio': {
      const Player = view.kind === 'video' ? PreviewVideo : PreviewAudio;
      return centered(<Player src={mediaSrc} unavailable={unavailable} link={link} />);
    }
    case 'card':
    case 'card-offering-text':
      return centered(
        <div className="flex flex-col items-center gap-3">
          <VersionCard name={read.name} />
          {view.kind === 'card-offering-text' ? (
            <ViewAsTextButton onClick={() => setForceText(true)} />
          ) : null}
        </div>,
      );
    default:
      return assertNeverAssetView(view);
  }
}

interface FileVersionPreviewProps {
  readonly path: string;
  readonly assetId: string;
  readonly entry: AssetVersion;
  readonly current: boolean;
  readonly restoreOutcome: { readonly text: string; readonly refused: boolean } | null;
  readonly onRestore: (() => void) | null;
  readonly onClose: () => void;
  readonly onUnreadable: () => void;
  readonly onShown?: (target?: HTMLElement) => void;
  readonly failureId: string;
}

export function FileVersionPreview({
  path,
  assetId,
  entry,
  current,
  restoreOutcome,
  onRestore,
  onClose,
  onUnreadable,
  onShown,
  failureId,
}: FileVersionPreviewProps) {
  const { t, i18n } = useLingui();
  const now = useActivityClock();
  const [state, setState] = useState<PreviewState>({ kind: 'loading' });
  const section = useRef<HTMLElement>(null);
  useFocusKeptAfterRemoval(section);
  const closeButton = useRef<HTMLButtonElement>(null);
  const shown = useEffectEvent(() => onShown?.(closeButton.current ?? undefined));
  useEffect(() => {
    shown();
  }, []);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const brain = useShownCloudBrainOnDesktop();
  const linkTarget: AssetVersionLinkTarget | null =
    brain === null ? null : { brain, assetId, storedVersion: entry.version };
  const linked = linkTarget !== null;
  const versionLink = useVersionLink(linkTarget);
  const retry = linked
    ? versionLink.readAgain
    : () => setRetryGeneration((generation) => generation + 1);
  const shownState: PreviewState = !linked
    ? state
    : versionLink.error !== null
      ? linkedReadRefusalOf(versionLink.error)
      : versionLink.read !== undefined
        ? { kind: 'ready', read: versionLink.read, href: versionLink.read.link }
        : { kind: 'loading' };
  useCloudOfflineRetry(
    shownState.kind === 'failed' && shownState.failure === 'offline'
      ? t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)
      : null,
    retry,
  );

  const onUnreadableRef = useRef(onUnreadable);
  useEffect(() => {
    onUnreadableRef.current = onUnreadable;
  });

  const linkedUnreadable = linked && shownState.kind === 'unreadable';
  useEffect(() => {
    if (linkedUnreadable) onUnreadableRef.current();
  }, [linkedUnreadable]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryGeneration restarts the probe after a retry.
  useEffect(() => {
    if (linked) return;
    const controller = new AbortController();
    setState({ kind: 'loading' });
    const load = async (): Promise<PreviewState | null> => {
      const href = assetVersionHref(assetId, entry.version);
      let probe: Response;
      try {
        probe = await fetch(href, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) return null;
        console.error('[file-history] version bytes probe failed', { error });
        return { kind: 'failed', failure: isCloudNetworkError(error) ? 'offline' : 'unavailable' };
      }
      if (probe.ok) return { kind: 'ready', read: entry, href };
      if (GONE_STATUSES.has(probe.status)) return { kind: 'unreadable' };
      console.error('[file-history] version bytes probe refused', { status: probe.status });
      return { kind: 'failed', failure: 'unavailable' };
    };
    void load().then((next) => {
      if (next === null || controller.signal.aborted) return;
      setState(next);
      if (next.kind === 'unreadable') onUnreadableRef.current();
    });
    return () => controller.abort();
  }, [assetId, entry, retryGeneration, linked]);

  const ready = shownState.kind === 'ready' ? shownState : null;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };

  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-label={t`Version from ${formatAbsoluteTime(entry.createdAt, i18n.locale, now)}`}
      data-file-version-preview={entry.version}
      className="flex h-full min-h-0 flex-col bg-background"
      onKeyDown={onKeyDown}
    >
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate text-sm text-foreground">
            {t`Version from ${formatAbsoluteTime(entry.createdAt, i18n.locale, now)}`}
          </span>
          {current ? <Badge variant="secondary">{t`Current`}</Badge> : null}
        </div>
        {ready !== null && !current && onRestore !== null ? (
          <Button size="sm" data-testid="file-version-restore" onClick={onRestore}>
            <RotateCcw data-icon="inline-start" aria-hidden="true" />
            {t`Restore`}
          </Button>
        ) : null}
        {ready !== null ? (
          <Button
            variant="outline-mono"
            size="sm"
            data-testid="file-version-download"
            onClick={() =>
              triggerDownload(attachmentHref(ready.href), ready.read.name, path, entry.version)
            }
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            {t`Download`}
          </Button>
        ) : null}
        <Button
          ref={closeButton}
          variant="ghost"
          size="icon-sm"
          aria-label={t`Close preview`}
          data-testid="file-version-preview-close"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <div
        role="status"
        aria-live="polite"
        data-testid="file-version-preview-status"
        className={cn(
          'shrink-0 px-3 py-2 text-xs',
          restoreOutcome === null && 'sr-only',
          restoreOutcome?.refused === true ? 'text-destructive' : 'text-muted-foreground',
        )}
      >
        {restoreOutcome?.text ?? null}
      </div>
      <div className="min-h-0 flex-1">
        {shownState.kind === 'loading' ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : null}
        <div
          className={
            shownState.kind === 'unreadable' || shownState.kind === 'failed'
              ? 'flex h-full flex-col items-center justify-center gap-3 p-4'
              : 'contents'
          }
        >
          <p
            id={failureId}
            role="status"
            className={cn(
              'text-sm text-muted-foreground',
              shownState.kind !== 'unreadable' && shownState.kind !== 'failed' && 'sr-only',
            )}
          >
            {shownState.kind === 'unreadable' ? (
              <span data-testid="file-version-unreadable">{t`No longer readable`}</span>
            ) : shownState.kind === 'failed' ? (
              shownState.failure === 'offline' ? (
                t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)
              ) : (
                t(historyRefusalMessage('unavailable'))
              )
            ) : null}
          </p>
          {shownState.kind === 'failed' && shownState.failure === 'unavailable' ? (
            <Button variant="outline" size="sm" onClick={retry}>
              {t`Retry`}
            </Button>
          ) : null}
        </div>
        {ready !== null ? (
          <VersionBody
            read={ready.read}
            href={ready.href}
            link={linked ? versionLink.source : null}
          />
        ) : null}
      </div>
    </section>
  );
}
