import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { parsePdfAnchor } from '@inkeep/openknowledge-core/utils/pdf-anchor';
import { Trans, useLingui } from '@lingui/react/macro';
import { Check, ChevronDown, PanelLeft, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { AssetUploadPlaceholder, PendingLocalAsset } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { Button } from '@/components/ui/base-button';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { OUT_OF_SCOPE_FILE_MESSAGE } from '@/lib/asset-read-refusal-copy';
import { forbiddenRefusal } from '@/lib/asset-text-client';
import { readOfflineAssetForUrl } from '@/lib/offline-assets';
import { assetNotReadyState } from './asset-not-ready.ts';
import {
  type LocalCopy,
  useFramedAssetRender,
  useLocalCopyAttempt,
} from './asset-render-source.ts';
import {
  type AssetVersion,
  assetRequestHref,
  useAssetFileName,
  useAssetReadKey,
  useAssetRenderPath,
  useAssetRequest,
  useAssetVersion,
} from './asset-upload-view.ts';
import { InlinePropText } from './InlineTextEdit.tsx';
import { computeBaseScale, type PdfLayoutMode } from './pdf-layout.ts';

interface PdfViewerProps {
  url?: string;
  local?: LocalCopy;
  version?: AssetVersion;
  title?: string;
  anchor?: string;
  fillContainer?: boolean;
  onLinkLoaded?: (url: string) => void;
  onLinkFailed?: (url: string) => void;
}

type PdfProps = Omit<
  PdfViewerProps,
  'url' | 'local' | 'version' | 'onLinkLoaded' | 'onLinkFailed'
> & { src?: string };

const DEFAULT_HEIGHT_PX = 600;

type LayoutMode = PdfLayoutMode;

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3.0;
const ZOOM_STEP = 0.25;

type PdfJsModule = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJsModule> | null = null;
function loadPdfjs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const mod = await import('pdfjs-dist');
      if (!mod.GlobalWorkerOptions.workerSrc) {
        const workerUrl = (await import('pdfjs-dist/build/pdf.worker.mjs?url')).default;
        mod.GlobalWorkerOptions.workerSrc = workerUrl;
      }
      return mod;
    })();
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

interface PageInfo {
  pageNumber: number;
  naturalWidth: number;
  naturalHeight: number;
}

type PdfDoc = import('pdfjs-dist').PDFDocumentProxy;
type PdfLoadingTask = import('pdfjs-dist').PDFDocumentLoadingTask;

type OutrightRefusal = 'refused' | 'out_of_scope';

class PdfAccessRefusedError extends Error {
  readonly refusal: OutrightRefusal;
  constructor(refusal: OutrightRefusal) {
    super('The server refused access to this PDF');
    this.name = 'PdfAccessRefusedError';
    this.refusal = refusal;
  }
}

async function refusedOutright(
  url: string,
  signal: AbortSignal,
): Promise<OutrightRefusal | undefined> {
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal });
  } catch {
    return undefined;
  }
  if (response.status !== 403) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const refusal = await forbiddenRefusal(response);
  if (refusal === 'link_expired') return undefined;
  return refusal ?? 'refused';
}

async function openSavedCopy(
  pdfjs: PdfJsModule,
  url: string,
  task: PdfLoadingTask,
  onTask: (task: PdfLoadingTask) => void,
  error: unknown,
  signal: AbortSignal,
): Promise<PdfDoc> {
  const saved = await readOfflineAssetForUrl(url);
  if (saved === null) throw error;
  void task.destroy().catch(() => {});
  const data = new Uint8Array(await saved.arrayBuffer());
  signal.throwIfAborted();
  const fallback = pdfjs.getDocument({ data });
  onTask(fallback);
  return fallback.promise;
}

async function openPdfDocument(
  pdfjs: PdfJsModule,
  url: string,
  onTask: (task: PdfLoadingTask) => void,
  signal: AbortSignal,
): Promise<PdfDoc> {
  const task = pdfjs.getDocument({ url });
  onTask(task);
  try {
    return await task.promise;
  } catch (error) {
    if (task.destroyed) throw error;
    if (isRefusedLink(error)) {
      void task.destroy().catch(() => {});
      const refusal = await refusedOutright(url, signal);
      signal.throwIfAborted();
      if (refusal !== undefined) throw new PdfAccessRefusedError(refusal);
      const again = pdfjs.getDocument({ url });
      onTask(again);
      try {
        return await again.promise;
      } catch (retryError) {
        if (again.destroyed || isPdfAnswer(retryError)) throw retryError;
        return openSavedCopy(pdfjs, url, again, onTask, retryError, signal);
      }
    }
    if (isPdfAnswer(error)) throw error;
    return openSavedCopy(pdfjs, url, task, onTask, error, signal);
  }
}

const PDF_ANSWERS = new Set([
  'ResponseException',
  'PasswordException',
  'InvalidPDFException',
  'AbortException',
]);

function isPdfAnswer(err: unknown): boolean {
  return err instanceof Error && PDF_ANSWERS.has(err.name);
}

const LINK_PDF_ANSWERS = new Set(['PasswordException', 'InvalidPDFException', 'AbortException']);

function isLinkLoadFailure(err: unknown): boolean {
  return !(err instanceof Error && LINK_PDF_ANSWERS.has(err.name));
}

async function openLinkedPdfDocument(
  pdfjs: PdfJsModule,
  url: string,
  onTask: (task: PdfLoadingTask) => void,
): Promise<PdfDoc> {
  const task = pdfjs.getDocument({ url });
  onTask(task);
  return task.promise;
}

function isRenderingCancelledError(err: unknown): boolean {
  return err instanceof Error && err.name === 'RenderingCancelledException';
}

function isRefusedLink(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'ResponseException' &&
    'status' in err &&
    err.status === 403
  );
}

function isConflictResponse(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'ResponseException' &&
    'status' in err &&
    err.status === 409
  );
}

function focusedWithin(container: HTMLElement | null): Element | null {
  const focused = document.activeElement;
  return focused !== null && container?.contains(focused) ? focused : null;
}

async function notReadyStateOf(
  url: string,
  signal: AbortSignal,
): Promise<UploadListingState | undefined> {
  try {
    return await assetNotReadyState(await fetch(url, { credentials: 'same-origin', signal }));
  } catch {
    return undefined;
  }
}

export function Pdf({ src, ...rest }: PdfProps) {
  const { href, local: localUrl, frame } = useFramedAssetRender(src);
  const path = useAssetRenderPath(src);
  const readKey = useAssetReadKey(path);
  const version = useAssetVersion(path);
  const fileName = useAssetFileName(src);
  if (frame.kind === 'refused') return null;
  if (frame.kind === 'not-shared') return <MediaNotShared className="my-2" />;
  const viewer = (
    <PdfSource
      key={readKey}
      {...rest}
      src={src}
      fileName={fileName}
      url={href}
      localUrl={localUrl}
      version={version}
    />
  );
  if (frame.kind === 'bare') return viewer;
  if (frame.kind === 'placeholder')
    return <AssetUploadPlaceholder view={frame.view} fileName={fileName} />;
  return (
    <PendingLocalAsset view={frame.view} fileName={fileName} block>
      {viewer}
    </PendingLocalAsset>
  );
}

function PdfSource({
  src,
  localUrl,
  ...props
}: Omit<PdfViewerProps, 'local'> & { src?: string; localUrl?: string; fileName: string }) {
  const access = useFileAccess();
  const request = useAssetRequest(src);
  const localCopy = useLocalCopyAttempt(localUrl);
  const local =
    localCopy.local === undefined ? undefined : { url: localCopy.local, fail: localCopy.fail };
  if (request.failed && local === undefined)
    return <MediaUnavailable className="my-2" onRetry={request.retry} />;
  const link = request.link;
  if (link !== null) {
    return (
      <PdfViewer
        key={link.attempt}
        {...props}
        local={local}
        url={request.href}
        version={undefined}
        onLinkLoaded={link.loaded}
        onLinkFailed={link.loadFailed}
      />
    );
  }
  if (access === null) return <PdfViewer {...props} local={local} />;
  return <PdfViewer {...props} local={local} url={request.href} />;
}

function linkLoadFailureOf(err: unknown): string {
  if (typeof err !== 'object' || err === null) return typeof err;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : 'unknown error';
  const status = 'status' in err && typeof err.status === 'number' ? ` (status ${err.status})` : '';
  return `${name}${status}`;
}

export function PdfViewer(props: PdfViewerProps & { fileName: string }) {
  const localUrl = props.local?.url;
  const awaitingListing = props.version?.kind === 'awaiting-listing';
  const requestUrl =
    localUrl ?? (props.url === undefined ? undefined : assetRequestHref(props.url, props.version));
  const { height: anchorHeight, viewerFragment } = parsePdfAnchor(props.anchor);
  const heightStyle: string =
    anchorHeight !== null
      ? `${anchorHeight}px`
      : props.fillContainer
        ? '100%'
        : `${DEFAULT_HEIGHT_PX}px`;

  const targetPage = parseTargetPage(viewerFragment);

  const containerRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const thumbRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const docRef = useRef<PdfDoc | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const focusBeforeFailure = useRef<Element | null>(null);

  const [pages, setPages] = useState<PageInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [errorIsFinal, setErrorIsFinal] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [notReady, setNotReady] = useState<UploadListingState | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(targetPage ?? 1);
  const [pageInputValue, setPageInputValue] = useState<string>(String(targetPage ?? 1));
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('fit-width');
  const [showThumbs, setShowThumbs] = useState<boolean>(false);
  const [layoutMenuOpen, setLayoutMenuOpen] = useState<boolean>(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [containerHeight, setContainerHeight] = useState<number>(0);
  const { t } = useLingui();
  const linked = props.onLinkFailed !== undefined;
  const localFailed = useEffectEvent((url: string) => props.local?.fail(url));
  const linkLoaded = useEffectEvent((url: string) => props.onLinkLoaded?.(url));
  const linkFailed = useEffectEvent((url: string) => props.onLinkFailed?.(url));

  const totalPages = pages.length;

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadAttempt restarts the load when the member retries.
  useEffect(() => {
    const docUrl = requestUrl;
    if (!docUrl) {
      setLoading(awaitingListing || linked);
      return;
    }
    let cancelled = false;
    let loadingTask: PdfLoadingTask | null = null;
    const lifetime = new AbortController();
    const focusedAtStart = focusedWithin(viewerRef.current);
    setLoading(true);
    setError(null);
    setErrorIsFinal(false);
    setNotReady(null);

    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        if (cancelled) return;
        /*
         * UPSTREAM(mozilla/pdf.js#18015): the `new Function` font/operator
         * compilation path and its `isEvalSupported` opt-out are both gone, so
         * there is no eval left here to harden.
         */
        const onTask = (task: PdfLoadingTask) => {
          loadingTask = task;
        };
        const doc =
          linked && localUrl === undefined
            ? await openLinkedPdfDocument(pdfjs, docUrl, onTask)
            : await openPdfDocument(pdfjs, docUrl, onTask, lifetime.signal);
        if (cancelled) {
          await doc.loadingTask.destroy();
          return;
        }
        docRef.current = doc;

        const meta: PageInfo[] = [];
        for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
          if (cancelled) return;
          const page = await doc.getPage(pageNumber);
          const v = page.getViewport({ scale: 1 });
          meta.push({ pageNumber, naturalWidth: v.width, naturalHeight: v.height });
        }
        if (cancelled) return;
        setPages(meta);
        if (localUrl === undefined) linkLoaded(docUrl);
      } catch (err) {
        if (cancelled) return;
        if (localUrl !== undefined) {
          localFailed(localUrl);
          return;
        }
        if (linked && isLinkLoadFailure(err)) {
          console.warn(`[Pdf] linked document load failed: ${linkLoadFailureOf(err)}`);
          linkFailed(docUrl);
          return;
        }
        const uploadState = isConflictResponse(err)
          ? await notReadyStateOf(docUrl, lifetime.signal)
          : undefined;
        if (cancelled) return;
        const focused =
          focusedWithin(viewerRef.current) ??
          (document.activeElement === document.body ? focusedAtStart : null);
        if (focused !== null) focusBeforeFailure.current = focused;
        setPages([]);
        if (uploadState !== undefined) setNotReady(uploadState);
        else if (err instanceof PdfAccessRefusedError && err.refusal === 'out_of_scope') {
          setError(t(OUT_OF_SCOPE_FILE_MESSAGE));
          setErrorIsFinal(true);
        } else if (err instanceof PdfAccessRefusedError)
          setError(t`This file could not be opened because access to it was refused.`);
        else if (isRefusedLink(err))
          setError(t`The link to this file expired before it finished loading.`);
        else setError(err instanceof Error ? err.message : t`Failed to load PDF`);
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      lifetime.abort();
      void loadingTask?.destroy().catch(() => {});
      loadingTask = null;
      docRef.current = null;
    };
  }, [requestUrl, localUrl, awaitingListing, linked, t, loadAttempt]);

  useLayoutEffect(() => {
    const focused = focusBeforeFailure.current;
    if (focused === null) return;
    focusBeforeFailure.current = null;
    if (!focused.isConnected) (retryRef.current ?? failureRef.current)?.focus();
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      setContainerWidth(el.clientWidth);
      setContainerHeight(el.clientHeight);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const doc = docRef.current;
    if (!doc || pages.length === 0 || containerWidth === 0) return;
    let cancelled = false;
    let activeRenderTask: import('pdfjs-dist').RenderTask | null = null;

    (async () => {
      try {
        const dpr = window.devicePixelRatio || 1;
        for (const info of pages) {
          if (cancelled) return;
          const canvas = pageRefs.current[info.pageNumber - 1];
          if (!canvas) continue;
          const baseScale = computeBaseScale(layoutMode, info, containerWidth, containerHeight);
          const effectiveScale = baseScale * zoomScale;
          const page = await doc.getPage(info.pageNumber);
          if (cancelled) return;
          const viewport = page.getViewport({ scale: effectiveScale });

          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          activeRenderTask = page.render({ canvas, canvasContext: ctx, viewport });
          await activeRenderTask.promise;
          activeRenderTask = null;
        }
        if (!cancelled) setLoading(false);
      } catch (err) {
        if (cancelled || isRenderingCancelledError(err) || docRef.current !== doc) return;
        console.warn('[Pdf] page render failed:', err);
        setError(err instanceof Error ? err.message : t`Failed to render PDF`);
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {}
        activeRenderTask = null;
      }
    };
  }, [pages, layoutMode, zoomScale, containerWidth, containerHeight, t]);

  useEffect(() => {
    if (!showThumbs) return;
    const doc = docRef.current;
    if (!doc || pages.length === 0) return;
    let cancelled = false;
    let activeRenderTask: import('pdfjs-dist').RenderTask | null = null;
    (async () => {
      try {
        const dpr = window.devicePixelRatio || 1;
        for (const info of pages) {
          if (cancelled) return;
          const canvas = thumbRefs.current[info.pageNumber - 1];
          if (!canvas) continue;
          const thumbScale = 120 / info.naturalWidth;
          const page = await doc.getPage(info.pageNumber);
          if (cancelled) return;
          const viewport = page.getViewport({ scale: thumbScale });
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          activeRenderTask = page.render({ canvas, canvasContext: ctx, viewport });
          await activeRenderTask.promise;
          activeRenderTask = null;
        }
      } catch (err) {
        if (!isRenderingCancelledError(err)) {
          console.warn('[Pdf] thumbnail render failed:', err);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {}
        activeRenderTask = null;
      }
    };
  }, [showThumbs, pages]);

  useEffect(() => {
    if (loading || !targetPage) return;
    const container = containerRef.current;
    const canvas = pageRefs.current[targetPage - 1];
    if (container && canvas) {
      container.scrollTop = canvas.offsetTop - container.offsetTop;
    }
  }, [loading, targetPage]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || pages.length === 0) return;
    let pending = false;
    const onScroll = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        const containerTop = container.scrollTop;
        let active = 1;
        for (const page of pages) {
          const canvas = pageRefs.current[page.pageNumber - 1];
          if (!canvas) continue;
          if (canvas.offsetTop - container.offsetTop <= containerTop + 40) {
            active = page.pageNumber;
          }
        }
        setCurrentPage(active);
        setPageInputValue(String(active));
      });
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, [pages]);

  useEffect(() => {
    if (!layoutMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      const root = containerRef.current?.closest('.ok-pdf');
      if (!root || !target || !root.contains(target)) {
        setLayoutMenuOpen(false);
        return;
      }
      const menu = root.querySelector('.ok-pdf-layout-menu');
      if (menu && !menu.contains(target)) setLayoutMenuOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [layoutMenuOpen]);

  const goToPage = (page: number) => {
    const clamped = Math.max(1, Math.min(totalPages || 1, page));
    setCurrentPage(clamped);
    setPageInputValue(String(clamped));
    const container = containerRef.current;
    const canvas = pageRefs.current[clamped - 1];
    if (container && canvas) {
      container.scrollTo({
        top: canvas.offsetTop - container.offsetTop,
        behavior: smoothScrollBehavior(),
      });
    }
  };

  const submitPageInput = () => {
    const n = Number.parseInt(pageInputValue, 10);
    if (Number.isNaN(n)) {
      setPageInputValue(String(currentPage));
      return;
    }
    goToPage(n);
  };

  const zoomIn = () => setZoomScale((z) => Math.min(ZOOM_MAX, +(z + ZOOM_STEP).toFixed(2)));
  const zoomOut = () => setZoomScale((z) => Math.max(ZOOM_MIN, +(z - ZOOM_STEP).toFixed(2)));
  const selectLayout = (mode: LayoutMode) => {
    setLayoutMode(mode);
    setLayoutMenuOpen(false);
    setZoomScale(1);
  };

  return (
    <div className="ok-pdf" ref={viewerRef} style={{ height: heightStyle }}>
      <div className="ok-pdf-toolbar" contentEditable={false}>
        <button
          type="button"
          onClick={() => setShowThumbs((v) => !v)}
          aria-label={showThumbs ? t`Hide thumbnails` : t`Show thumbnails`}
          aria-pressed={showThumbs}
          className="ok-pdf-btn"
          title={t`Toggle thumbnails`}
        >
          <PanelLeft size={14} aria-hidden="true" />
        </button>
        <InlinePropText
          propName="title"
          value={props.title}
          fallback="PDF"
          className="ok-pdf-title"
          ariaLabel={t`Title`}
        />
        {totalPages > 0 && (
          <div className="ok-pdf-controls">
            <form
              className="ok-pdf-page-form"
              onSubmit={(e) => {
                e.preventDefault();
                submitPageInput();
              }}
            >
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className="ok-pdf-page-input"
                value={pageInputValue}
                onChange={(e) => setPageInputValue(e.target.value.replace(/[^0-9]/g, ''))}
                onBlur={submitPageInput}
                aria-label={t`Page number`}
              />
            </form>
            <span className="ok-pdf-page-of">
              <Trans>of {totalPages}</Trans>
            </span>

            <span className="ok-pdf-divider" aria-hidden="true" />

            <button
              type="button"
              onClick={zoomOut}
              disabled={zoomScale <= ZOOM_MIN}
              aria-label={t`Zoom out`}
              className="ok-pdf-btn"
              title={t`Zoom out`}
            >
              <ZoomOut size={14} aria-hidden="true" />
            </button>
            <span className="ok-pdf-zoom-display" aria-live="polite">
              {Math.round(zoomScale * 100)}%
            </span>
            <button
              type="button"
              onClick={zoomIn}
              disabled={zoomScale >= ZOOM_MAX}
              aria-label={t`Zoom in`}
              className="ok-pdf-btn"
              title={t`Zoom in`}
            >
              <ZoomIn size={14} aria-hidden="true" />
            </button>

            <span className="ok-pdf-divider" aria-hidden="true" />

            <div className="ok-pdf-layout-menu">
              <button
                type="button"
                onClick={() => setLayoutMenuOpen((v) => !v)}
                aria-label={t`Layout options`}
                aria-haspopup="menu"
                aria-expanded={layoutMenuOpen}
                className="ok-pdf-btn"
                title={t`Layout`}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              {layoutMenuOpen && (
                <div role="menu" className="ok-pdf-menu">
                  <LayoutMenuItem
                    label={t`Fit width`}
                    active={layoutMode === 'fit-width'}
                    onSelect={() => selectLayout('fit-width')}
                  />
                  <LayoutMenuItem
                    label={t`Fit height`}
                    active={layoutMode === 'fit-height'}
                    onSelect={() => selectLayout('fit-height')}
                  />
                  <hr className="ok-pdf-menu-divider" />
                  <LayoutMenuItem
                    label={t`Single page`}
                    active={layoutMode === 'single'}
                    onSelect={() => selectLayout('single')}
                  />
                  <LayoutMenuItem
                    label={t`Two-page (odd)`}
                    active={layoutMode === 'two-odd'}
                    onSelect={() => selectLayout('two-odd')}
                  />
                  <LayoutMenuItem
                    label={t`Two-page (even)`}
                    active={layoutMode === 'two-even'}
                    onSelect={() => selectLayout('two-even')}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="ok-pdf-body">
        {showThumbs && (
          <aside className="ok-pdf-sidebar" aria-label={t`Page thumbnails`}>
            {pages.map((info, i) => {
              const { pageNumber } = info;
              return (
                <button
                  type="button"
                  key={pageNumber}
                  className="ok-pdf-thumb"
                  data-active={currentPage === pageNumber || undefined}
                  onClick={() => goToPage(pageNumber)}
                  aria-label={t`Jump to page ${pageNumber}`}
                >
                  <canvas
                    ref={(el) => {
                      thumbRefs.current[i] = el;
                    }}
                    className="ok-pdf-thumb-canvas"
                  />
                  <span className="ok-pdf-thumb-num">{pageNumber}</span>
                </button>
              );
            })}
          </aside>
        )}
        <div className="ok-pdf-pages" ref={containerRef} data-layout={layoutMode}>
          {loading && (
            <div className="ok-pdf-loading">
              <Trans>Loading PDF</Trans>
            </div>
          )}
          {notReady && (
            <div ref={failureRef} tabIndex={-1}>
              <AssetUploadPlaceholder
                view={notReady === 'incomplete' ? { kind: 'unfinished' } : { kind: 'uploading' }}
                fileName={props.fileName}
              />
            </div>
          )}
          {error && (
            <div className="ok-pdf-error" role="alert" ref={failureRef} tabIndex={-1}>
              <Trans>Failed to load PDF: {error}</Trans>
              {!errorIsFinal && (
                <Button
                  ref={retryRef}
                  variant="outline"
                  size="sm"
                  className="ml-2"
                  onClick={() => setLoadAttempt((attempt) => attempt + 1)}
                >
                  <Trans>Retry</Trans>
                </Button>
              )}
            </div>
          )}
          {Array.from({ length: totalPages }, (_, i) => {
            const pageNumber = i + 1;
            return (
              <canvas
                key={pageNumber}
                ref={(el) => {
                  pageRefs.current[i] = el;
                }}
                className="ok-pdf-page"
                aria-label={t`Page ${pageNumber}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface LayoutMenuItemProps {
  label: string;
  active: boolean;
  onSelect: () => void;
}

function LayoutMenuItem(props: LayoutMenuItemProps) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={props.active}
      className="ok-pdf-menu-item"
      data-active={props.active || undefined}
      onClick={props.onSelect}
    >
      <span className="ok-pdf-menu-check" aria-hidden="true">
        {props.active && <Check size={14} />}
      </span>
      {props.label}
    </button>
  );
}

function parseTargetPage(viewerFragment: string): number | null {
  if (!viewerFragment) return null;
  for (const segment of viewerFragment.split('&')) {
    const eq = segment.indexOf('=');
    if (eq < 0) continue;
    if (segment.slice(0, eq) === 'page') {
      const n = Number.parseInt(segment.slice(eq + 1), 10);
      if (!Number.isNaN(n) && n >= 1) return n;
    }
  }
  return null;
}
