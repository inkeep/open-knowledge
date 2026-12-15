import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useLingui } from '@lingui/react/macro';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  XIcon,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { fileDownloadHref, triggerDownload } from '@/lib/asset-download';
import { openExternalUrl } from '@/lib/external-link';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import { cn } from '@/lib/utils';
import type { PageIntent, ViewerImage } from './page-images';
import {
  clampView,
  detailScale,
  FIT,
  maxScale,
  type Point,
  panBy,
  type ZoomFrame,
  type ZoomView,
  zoomAbout,
} from './viewer-zoom';

interface ViewState {
  readonly entry: string;
  readonly zoom: ZoomView;
  readonly pull: number;
  readonly animate: boolean;
  readonly max: number;
}

type Gesture =
  | { kind: 'press'; id: number; start: Point; onPicture: boolean }
  | { kind: 'pan'; id: number; last: Point }
  | { kind: 'swipe'; id: number; start: Point; travel: Point }
  | { kind: 'pinch'; distance: number; mid: Point }
  | { kind: 'idle' };

type LoadState = 'loading' | 'loaded' | 'failed';

const ZOOM_STEP = 1.5;
const KEY_PAN_PX = 80;
const PAGE_SWIPE_PX = 48;
const FIT_SNAP = 1.05;
const DRAG_SLOP_PX = { mouse: 4, touch: 10 } as const;
const SETTLE = 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)';
const NO_ENTRY = '';

const restingView = (entry: string): ViewState => ({
  entry,
  zoom: FIT,
  pull: 0,
  animate: false,
  max: Number.POSITIVE_INFINITY,
});

const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

function isOpenableAddress(src: string): boolean {
  const protocol = URL.parse(src, document.baseURI)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

const KEY_PAN: Readonly<Record<string, Point>> = {
  ArrowUp: { x: 0, y: KEY_PAN_PX },
  ArrowDown: { x: 0, y: -KEY_PAN_PX },
  ArrowLeft: { x: KEY_PAN_PX, y: 0 },
  ArrowRight: { x: -KEY_PAN_PX, y: 0 },
};

interface ImageViewerProps {
  readonly images: readonly ViewerImage[];
  readonly index: number;
  readonly open: boolean;
  readonly onPage: (intent: PageIntent) => boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onClosed: () => void;
}

export function ImageViewer({
  images,
  index,
  open,
  onPage,
  onOpenChange,
  onClosed,
}: ImageViewerProps) {
  const { t } = useLingui();
  const reducedMotion = useReducedMotion();
  const image = images[index];
  const count = images.length;
  const position = index + 1;
  const src = image?.src ?? '';
  const entry = `${index}\u0000${src}`;
  const caption = image?.caption ?? '';
  const name = image?.name ? escapeNameForDisplay(image.name) : '';

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const pictureRef = useRef<HTMLImageElement | null>(null);
  const [picture, setPicture] = useState<HTMLImageElement | null>(null);
  const [captionEl, setCaptionEl] = useState<HTMLParagraphElement | null>(null);
  const [captionHeight, setCaptionHeight] = useState(0);

  const [view, setView] = useState<ViewState>(() => restingView(entry));
  const viewRef = useRef<ViewState>(view);
  const shown = view.entry === entry ? view : restingView(entry);
  const zoomed = shown.zoom.scale > 1;

  const [load, setLoad] = useState<{ src: string; state: LoadState }>({ src, state: 'loading' });
  const loadState: LoadState = load.src === src ? load.state : 'loading';

  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture>({ kind: 'idle' });

  const attachStage = (element: HTMLDivElement | null) => {
    stageRef.current = element;
    setStage(element);
  };

  const attachPicture = (element: HTMLImageElement | null) => {
    pictureRef.current = element;
    setPicture(element);
  };

  useLayoutEffect(() => {
    if (!captionEl) {
      setCaptionHeight(0);
      return;
    }
    const measure = () => setCaptionHeight(captionEl.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(captionEl);
    return () => observer.disconnect();
  }, [captionEl]);

  useLayoutEffect(() => {
    const picture = pictureRef.current;
    if (picture?.complete && picture.naturalWidth > 0) setLoad({ src, state: 'loaded' });
  }, [src]);

  const current = (): ViewState =>
    viewRef.current.entry === entry ? viewRef.current : restingView(entry);

  const commit = (patch: Partial<Omit<ViewState, 'entry'>>) => {
    const next = { ...current(), ...patch };
    viewRef.current = next;
    setView(next);
  };

  const frameOf = (): ZoomFrame | null => {
    const picture = pictureRef.current;
    const host = stageRef.current;
    if (!picture || !host || picture.naturalWidth === 0) return null;
    const size = { width: picture.offsetWidth, height: picture.offsetHeight };
    if (size.width === 0 || size.height === 0) return null;
    const natural = { width: picture.naturalWidth, height: picture.naturalHeight };
    return {
      picture: size,
      stage: { width: host.clientWidth, height: host.clientHeight },
      offset: {
        x: picture.offsetLeft + size.width / 2 - host.clientWidth / 2,
        y: picture.offsetTop + size.height / 2 - host.clientHeight / 2,
      },
      max: maxScale(size, natural),
    };
  };

  const onStageResize = useEffectEvent(() => {
    if (current().zoom.scale <= 1) return;
    const frame = frameOf();
    if (frame) commit({ zoom: clampView(current().zoom, frame), animate: false, max: frame.max });
  });

  useEffect(() => {
    if (!stage) return;
    const observer = new ResizeObserver(() => onStageResize());
    observer.observe(stage);
    if (picture) observer.observe(picture);
    return () => observer.disconnect();
  }, [stage, picture]);

  const pointAt = (clientX: number, clientY: number): Point | null => {
    const picture = pictureRef.current;
    const host = stageRef.current;
    if (!picture || !host) return null;
    const rect = host.getBoundingClientRect();
    return {
      x: clientX - (rect.left + host.clientLeft + picture.offsetLeft + picture.offsetWidth / 2),
      y: clientY - (rect.top + host.clientTop + picture.offsetTop + picture.offsetHeight / 2),
    };
  };

  const zoomTo = (scale: number, point: Point | null, animate: boolean) => {
    const frame = frameOf();
    if (!frame) return;
    const about = point ?? { x: -frame.offset.x, y: -frame.offset.y };
    commit({
      zoom: zoomAbout(current().zoom, scale, about, frame),
      animate,
      max: frame.max,
      pull: 0,
    });
  };

  const zoomBy = (factor: number) => zoomTo(current().zoom.scale * factor, null, true);

  const resetZoom = () => commit({ zoom: FIT, animate: true, pull: 0 });

  const panByKey = (delta: Point) => {
    const frame = frameOf();
    if (frame)
      commit({ zoom: panBy(current().zoom, delta, frame), animate: false, max: frame.max });
  };

  const toggleZoomAt = (point: Point | null) => {
    if (current().zoom.scale > 1) {
      resetZoom();
      return;
    }
    const picture = pictureRef.current;
    const frame = frameOf();
    if (!picture || !frame) return;
    zoomTo(
      detailScale(frame.picture, { width: picture.naturalWidth, height: picture.naturalHeight }),
      point,
      true,
    );
  };

  const hasPrevious = index > 0;
  const hasNext = index < count - 1;

  const page = (intent: PageIntent) => {
    if (!onPage(intent)) return;
    gesture.current = { kind: 'idle' };
    const resting = restingView(NO_ENTRY);
    viewRef.current = resting;
    setView(resting);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const pan = KEY_PAN[event.key];
    const panning =
      pan !== undefined &&
      current().zoom.scale > 1 &&
      (event.shiftKey || event.key === 'ArrowUp' || event.key === 'ArrowDown');
    if (panning) panByKey(pan);
    else if (pan !== undefined && event.shiftKey) return;
    else if (event.key === 'ArrowLeft') page('previous');
    else if (event.key === 'ArrowRight') page('next');
    else if (event.key === 'Home') page('first');
    else if (event.key === 'End') page('last');
    else if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP);
    else if (event.key === '-') zoomBy(1 / ZOOM_STEP);
    else if (event.key === '0') resetZoom();
    else return;
    event.preventDefault();
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button')) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { kind: 'pinch', distance: distance(a, b), mid: midpoint(a, b) };
      if (current().pull !== 0) commit({ pull: 0, animate: true });
      return;
    }
    if (pointers.current.size === 1) {
      gesture.current = {
        kind: 'press',
        id: event.pointerId,
        start: point,
        onPicture: event.target === pictureRef.current,
      };
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    const active = gesture.current;
    if (active.kind === 'pinch') {
      const values = [...pointers.current.values()];
      if (values.length < 2) return;
      const [a, b] = values;
      const mid = midpoint(a, b);
      const spread = distance(a, b);
      const frame = frameOf();
      const about = pointAt(active.mid.x, active.mid.y);
      if (frame && about && active.distance > 0) {
        const scaled = zoomAbout(
          current().zoom,
          (current().zoom.scale * spread) / active.distance,
          about,
          frame,
        );
        const moved = panBy(scaled, { x: mid.x - active.mid.x, y: mid.y - active.mid.y }, frame);
        commit({ zoom: moved, animate: false, max: frame.max });
      }
      gesture.current = { kind: 'pinch', distance: spread, mid };
      return;
    }
    if (active.kind === 'press' && active.id === event.pointerId) {
      const slop = event.pointerType === 'touch' ? DRAG_SLOP_PX.touch : DRAG_SLOP_PX.mouse;
      if (distance(point, active.start) < slop) return;
      if (current().zoom.scale > 1)
        gesture.current = { kind: 'pan', id: event.pointerId, last: active.start };
      else if (event.pointerType !== 'mouse')
        gesture.current = {
          kind: 'swipe',
          id: event.pointerId,
          start: active.start,
          travel: { x: 0, y: 0 },
        };
      else {
        gesture.current = { kind: 'idle' };
        return;
      }
    }
    const next = gesture.current;
    if (next.kind === 'pan' && next.id === event.pointerId) {
      const frame = frameOf();
      if (frame) {
        commit({
          zoom: panBy(
            current().zoom,
            { x: point.x - next.last.x, y: point.y - next.last.y },
            frame,
          ),
          animate: false,
          max: frame.max,
        });
      }
      gesture.current = { ...next, last: point };
    } else if (next.kind === 'swipe' && next.id === event.pointerId) {
      const travel = { x: point.x - next.start.x, y: point.y - next.start.y };
      gesture.current = { ...next, travel };
      commit({ pull: travel.x, animate: false });
    }
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const active = gesture.current;
    const released = event.type === 'pointerup';
    if (active.kind === 'press') {
      gesture.current = { kind: 'idle' };
      if (!released) return;
      if (active.onPicture) toggleZoomAt(pointAt(event.clientX, event.clientY));
      else onOpenChange(false);
      return;
    }
    if (active.kind === 'swipe') {
      gesture.current = { kind: 'idle' };
      commit({ pull: 0, animate: true });
      const { x, y } = active.travel;
      if (released && Math.abs(x) >= PAGE_SWIPE_PX && Math.abs(x) > Math.abs(y))
        page(x < 0 ? 'next' : 'previous');
      return;
    }
    if (active.kind === 'pinch') {
      if (current().zoom.scale < FIT_SNAP) resetZoom();
      gesture.current = { kind: 'idle' };
      return;
    }
    if (pointers.current.size === 0) gesture.current = { kind: 'idle' };
  };

  const onWheel = useEffectEvent((event: WheelEvent) => {
    const overCaption =
      captionEl !== null && event.target instanceof Node && captionEl.contains(event.target);
    if (overCaption && captionEl.scrollHeight > captionEl.clientHeight) return;
    event.preventDefault();
    const point = pointAt(event.clientX, event.clientY);
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const sensitivity = event.ctrlKey ? 0.01 : 0.002;
    zoomTo(current().zoom.scale * Math.exp(-event.deltaY * unit * sensitivity), point, false);
  });

  useEffect(() => {
    if (!stage) return;
    const listener = (event: WheelEvent) => onWheel(event);
    stage.addEventListener('wheel', listener, { passive: false });
    return () => stage.removeEventListener('wheel', listener);
  }, [stage]);

  const downloadable =
    image !== undefined && image.assetPath !== null && image.authoredSrc !== null;
  const openable = image !== undefined && !downloadable && isOpenableAddress(image.src);

  const download = () => {
    if (!image) return;
    if (image.assetPath !== null && image.authoredSrc !== null) {
      triggerDownload(fileDownloadHref(image.authoredSrc), image.name, image.assetPath);
      return;
    }
    openExternalUrl(URL.parse(image.src, document.baseURI)?.href ?? image.src);
  };

  const labels = {
    previous: t`Previous image`,
    next: t`Next image`,
    zoomIn: t`Zoom in`,
    zoomOut: t`Zoom out`,
    download: t`Download`,
    openOriginal: t`Open original`,
    close: t`Close`,
  };
  const transform = `translate(${shown.zoom.x + shown.pull}px, ${shown.zoom.y}px) scale(${shown.zoom.scale})`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={stageRef}
        overlayClassName="bg-background/95 supports-backdrop-filter:backdrop-blur-md"
        className="top-0 left-0 h-dvh max-h-none w-dvw max-w-none translate-x-0 translate-y-0 gap-0 rounded-none bg-transparent p-0 text-foreground ring-0 sm:max-w-none forced-colors:border-0"
        data-image-viewer-dialog=""
        onKeyDown={onKeyDown}
      >
        <header
          className={cn(
            'flex shrink-0 items-center gap-3 px-4 pb-2',
            isOkDesktopHost() ? 'pt-12' : 'pt-3',
          )}
        >
          <DialogTitle className="min-w-0 flex-1 truncate font-mono text-[13px] leading-5 font-medium">
            {name || t`Image`}
          </DialogTitle>
          {count > 1 ? (
            <span aria-hidden="true" className="text-xs text-muted-foreground tabular-nums">
              {t`${position} / ${count}`}
            </span>
          ) : null}
          <span className="sr-only" aria-live="polite">
            {count > 1 ? t`Image ${position} of ${count}` : ''}
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={labels.zoomOut}
              title={labels.zoomOut}
              disabled={!zoomed}
              focusableWhenDisabled
              onClick={() => zoomBy(1 / ZOOM_STEP)}
            >
              <ZoomOut />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={labels.zoomIn}
              title={labels.zoomIn}
              disabled={loadState !== 'loaded' || shown.zoom.scale >= shown.max}
              focusableWhenDisabled
              onClick={() => zoomBy(ZOOM_STEP)}
            >
              <ZoomIn />
            </Button>
            {downloadable ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={labels.download}
                title={labels.download}
                onClick={download}
              >
                <Download />
              </Button>
            ) : null}
            {openable ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={labels.openOriginal}
                title={labels.openOriginal}
                onClick={download}
              >
                <ExternalLink />
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={labels.close}
              title={labels.close}
              onClick={() => onOpenChange(false)}
            >
              <XIcon />
            </Button>
          </div>
        </header>
        <div
          ref={attachStage}
          tabIndex={-1}
          data-image-viewer-stage=""
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          className={cn(
            'relative flex min-h-0 flex-1 touch-none flex-col items-center justify-center overflow-hidden px-3 pb-4 outline-none sm:px-16',
            zoomed && 'cursor-grab active:cursor-grabbing',
          )}
        >
          {image ? (
            <img
              key={src}
              ref={attachPicture}
              src={src}
              alt={image.alt}
              crossOrigin={image.crossOrigin}
              referrerPolicy={image.referrerPolicy}
              draggable={false}
              onLoad={() => setLoad({ src, state: 'loaded' })}
              onError={() => setLoad({ src, state: 'failed' })}
              className={cn(
                'block max-w-full min-h-0 object-contain select-none',
                zoomed ? '' : 'cursor-zoom-in',
                loadState === 'loaded' ? 'opacity-100' : 'opacity-0',
              )}
              style={{
                maxHeight: `calc(100% - ${captionHeight}px)`,
                transform,
                transition: shown.animate && !reducedMotion ? SETTLE : 'none',
              }}
            />
          ) : null}
          {loadState === 'loading' ? (
            <span className="absolute inset-0 grid place-items-center">
              <Spinner />
            </span>
          ) : null}
          {loadState === 'failed' ? (
            <p className="absolute inset-0 grid place-items-center text-sm text-muted-foreground">
              {t`Image couldn't be displayed`}
            </p>
          ) : null}
          {caption ? (
            <DialogDescription
              ref={setCaptionEl}
              inert={zoomed}
              className={cn(
                'max-h-[30%] max-w-2xl shrink-0 overflow-y-auto pt-3 text-center text-sm text-balance text-foreground/80 subtle-scrollbar transition-opacity',
                zoomed && 'pointer-events-none opacity-0',
              )}
            >
              {caption}
            </DialogDescription>
          ) : null}
          {count > 1 ? (
            <>
              <PageButton
                side="left"
                label={labels.previous}
                disabled={!hasPrevious}
                onClick={() => page('previous')}
              />
              <PageButton
                side="right"
                label={labels.next}
                disabled={!hasNext}
                onClick={() => page('next')}
              />
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PageButton({
  side,
  label,
  disabled,
  onClick,
}: {
  readonly side: 'left' | 'right';
  readonly label: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const Icon = side === 'left' ? ChevronLeft : ChevronRight;
  return (
    <Button
      variant="outline"
      size="icon-lg"
      aria-label={label}
      title={label}
      disabled={disabled}
      focusableWhenDisabled
      onClick={onClick}
      data-image-viewer-page={side}
      className={cn(
        'absolute inset-y-0 my-auto rounded-full bg-card/80 shadow-sm backdrop-blur-sm',
        side === 'left' ? 'left-3' : 'right-3',
      )}
    >
      <Icon />
    </Button>
  );
}
