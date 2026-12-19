import { Trans, useLingui } from '@lingui/react/macro';
import type { PanzoomObject } from '@panzoom/panzoom';
import type { MermaidWysiwygEditor, TextEdit } from '@visimer/core';
import type { MermaidCanvasView, MermaidLike } from '@visimer/dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Maximize2,
  RefreshCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { type ComponentProps, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { createActivityParks, useActivityPark } from '@/lib/activity-park.tsx';
import { chunkLoadCopy } from '@/lib/chunk-load-copy.ts';
import { isChunkLoadError, isChunkLoadMessage } from '@/lib/chunk-load-error.ts';
import { loadMermaid, MermaidResourceLoadError } from '@/lib/mermaid-renderer';
import { createRetryingLoader } from '@/lib/retrying-loader.ts';
import { cn } from '@/lib/utils.ts';
import { useEditorTakesEdits } from '../document-access';
import { scheduleInlineMermaid } from './inline-mermaid-admission';
import { registerFirstLayout } from './inline-mermaid-layout';
import { useJsxComponentHost } from './jsx-host-context.tsx';
import { useAppColorMode } from './use-app-color-mode.ts';

export interface MermaidSourceBinding {
  canEdit: boolean;
  commitChart: (next: string, edits: readonly TextEdit[]) => string;
  onHistoryShortcut?: (direction: 'undo' | 'redo') => void;
}

interface MermaidProps {
  chart?: string;
  className?: string;
  editBinding?: MermaidSourceBinding;
  onExpand?: () => void;
  fullScreen?: boolean;
}

type RenderState =
  | { status: 'rendering' | 'ready' }
  | { status: 'error'; error: string }
  | { status: 'stale-chunk' };

const MERMAID_ZOOM_MIN = 0.5;
const MERMAID_ZOOM_MAX = 4;
const MERMAID_ZOOM_STEP = 0.25;
const DEFAULT_PANZOOM_VIEWPORT = { startX: 0, startY: 0, startScale: 1 };

export function compensatedMaxScale(paintedWidth: number, viewBoxWidth: number): number {
  if (viewBoxWidth <= 0 || paintedWidth <= 0) return MERMAID_ZOOM_MAX;
  const displayScale = paintedWidth / viewBoxWidth;
  return Math.max(MERMAID_ZOOM_MAX, MERMAID_ZOOM_MAX / displayScale);
}

const MERMAID_PAN_STEP = 48;
const MERMAID_PAN_ANIMATE_MS = 200;
const MERMAID_PAN_EASING = 'ease-out';
const buttonProps: ComponentProps<typeof Button> = {
  type: 'button',
  size: 'icon-sm',
  variant: 'secondary',
  className: 'border-border',
};

const loadWysiwyg = createRetryingLoader(() =>
  Promise.all([import('@visimer/core'), import('@visimer/dom')]),
);

const MERMAID_DARK_THEME_VARIABLES = {
  fontFamily:
    'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  background: '#0b0b0d',
  primaryColor: '#1c1c1f',
  primaryTextColor: '#f5f5f7',
  primaryBorderColor: '#2a2a2e',
  secondaryColor: '#242427',
  secondaryTextColor: '#f5f5f7',
  secondaryBorderColor: '#2a2a2e',
  tertiaryColor: '#2c2c30',
  tertiaryTextColor: '#f5f5f7',
  tertiaryBorderColor: '#2a2a2e',
  mainBkg: '#1c1c1f',
  lineColor: '#5a5a63',
  textColor: '#f5f5f7',
  actorBkg: '#1c1c1f',
  actorBorder: '#2a2a2e',
  actorTextColor: '#f5f5f7',
  actorLineColor: '#4a4a52',
  signalColor: '#8b8b93',
  signalTextColor: '#a1a1a9',
  labelBoxBkgColor: '#1c1c1f',
  labelBoxBorderColor: '#4a4a52',
  labelTextColor: '#a1a1a9',
  loopTextColor: '#a1a1a9',
  nodeBorder: '#1c1c1f',
  clusterBkg: '#141416',
  clusterBorder: '#2a2a2e',
  defaultLinkColor: '#5a5a63',
  edgeLabelBackground: '#0b0b0d',
  titleColor: '#a1a1a9',
  noteBkgColor: '#c88a1e',
  noteTextColor: '#ffffff',
  noteBorderColor: '#c88a1e',
  activationBkgColor: '#2c2c30',
  activationBorderColor: '#3a3a40',
} as const;

export function mermaidConfigFor(colorMode: 'light' | 'dark'): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: colorMode === 'dark' ? 'dark' : 'default',
    themeVariables: colorMode === 'dark' ? MERMAID_DARK_THEME_VARIABLES : undefined,
    suppressErrorRendering: true,
  };
}

export const loadPanzoom = createRetryingLoader(() =>
  import('@panzoom/panzoom').then((mod) => mod.default),
);

const CANVAS_CONTAINED_EVENTS = [
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'pointerdown',
  'pointerup',
  'keydown',
  'keyup',
  'keypress',
] as const;

interface MermaidRenderInputs {
  id: string;
  chart: string;
  theme: unknown;
}

function trackMermaidRenderInputs(mermaid: MermaidLike, container: HTMLElement) {
  let theme: unknown;
  let candidate: MermaidRenderInputs | undefined;
  let installed: MermaidRenderInputs | undefined;

  function resolveInstalledRender(id: string): MermaidRenderInputs | undefined {
    if (candidate?.id === id) {
      installed = candidate;
      candidate = undefined;
    }
    return installed?.id === id ? installed : undefined;
  }

  const renderer: MermaidLike = {
    initialize(config) {
      theme = config.theme;
      mermaid.initialize(config);
    },
    parse: (code, options) => mermaid.parse(code, options),
    render(id, chart) {
      if (id.startsWith('mw-render-')) {
        const svg = container.querySelector('svg');
        if (svg) resolveInstalledRender(svg.id);
        candidate = { id, chart, theme };
      }
      return mermaid.render(id, chart);
    },
  };
  return { renderer, resolveInstalledRender };
}

interface MermaidPanzoom {
  instance: PanzoomObject;
  controls: PanzoomObject;
  target: SVGElement;
  rendered: MermaidRenderInputs | undefined;
  maxScaleObserver: ResizeObserver | null;
}

interface MermaidCanvas {
  editor: MermaidWysiwygEditor;
  view: MermaidCanvasView;
  colorMode: 'light' | 'dark';
  resolveInstalledRender: (id: string) => MermaidRenderInputs | undefined;
  panzoom: MermaidPanzoom | null;
}

function destroyPanzoom(panzoom: MermaidPanzoom | null): void {
  panzoom?.instance.destroy();
  panzoom?.maxScaleObserver?.disconnect();
}

function destroyMermaidCanvas(canvas: MermaidCanvas): void {
  destroyPanzoom(canvas.panzoom);
  canvas.view.destroy();
}

const PARKED_CANVAS_LIMIT = 32;

const canvasParks = createActivityParks<HTMLElement, MermaidCanvas>({
  capacity: PARKED_CANVAS_LIMIT,
  dispose: destroyMermaidCanvas,
});

const READY_STATE: RenderState = { status: 'ready' };

export function MermaidView({
  chart = '',
  className,
  editBinding,
  onExpand,
  fullScreen = false,
}: MermaidProps) {
  const { t } = useLingui();
  const [state, setState] = useState<RenderState>({ status: 'rendering' });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const colorMode = useAppColorMode();
  const host = useJsxComponentHost();
  const canvasPark = useActivityPark(canvasParks);
  const hostTakesEdits = useEditorTakesEdits(host?.editor);
  const canEdit = editBinding ? editBinding.canEdit : hostTakesEdits;
  const canvasRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef(host);
  useLayoutEffect(() => {
    hostRef.current = host;
  }, [host]);
  const editBindingRef = useRef(editBinding);
  useLayoutEffect(() => {
    editBindingRef.current = editBinding;
  }, [editBinding]);
  const chartRef = useRef(chart);
  useLayoutEffect(() => {
    chartRef.current = chart;
  }, [chart]);
  const canEditRef = useRef(canEdit);
  useLayoutEffect(() => {
    canEditRef.current = canEdit;
  }, [canEdit]);
  const colorModeRef = useRef(colorMode);
  useLayoutEffect(() => {
    colorModeRef.current = colorMode;
  }, [colorMode]);
  const activeCanvasRef = useRef<MermaidCanvas | null>(null);
  const panzoomRef = useRef<PanzoomObject | null>(null);
  const [panzoomFailed, setPanzoomFailed] = useState(false);
  const coldLayout = useRef<ReturnType<typeof registerFirstLayout> | null>(null);
  const loadFailedRef = useRef(false);

  const hasChart = Boolean(chart.trim());
  const inline = host !== null && !fullScreen && !editBinding;
  const standalone = !fullScreen && editBinding !== undefined;
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadAttempt;
    const container = canvasRef.current;
    if (!hasChart || !container) return;
    let disposed = false;
    let finishAdmission: (() => void) | undefined;
    let canvas: MermaidCanvas | null = null;
    let hasRendered = false;
    const keepWhenHidden = !fullScreen;
    const offs: Array<() => void> = [];

    function commitChartSource(newChart: string, edits: readonly TextEdit[]): string | undefined {
      const binding = editBindingRef.current;
      if (binding) {
        return binding.commitChart(newChart, edits);
      }
      const h = hostRef.current;
      if (!h) return undefined;
      const pos = h.getPos();
      if (typeof pos !== 'number') return undefined;
      const node = h.editor.state.doc.nodeAt(pos);
      if (node?.type.name !== 'jsxComponent') return undefined;
      const currentProps = (node.attrs.props as Record<string, unknown>) ?? {};
      try {
        h.editor.view.dispatch(
          h.editor.state.tr.setNodeMarkup(pos, null, {
            ...node.attrs,
            props: { ...currentProps, chart: newChart },
            sourceDirty: true,
          }),
        );
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
      }
    }

    const attachPanzoom = (target: MermaidCanvas): void => {
      const svgElement = container.querySelector<SVGElement>('svg');
      const previous = target.panzoom;
      if (previous?.target === svgElement) return;
      const rendered = svgElement ? target.resolveInstalledRender(svgElement.id) : undefined;
      let startViewport = DEFAULT_PANZOOM_VIEWPORT;
      if (
        previous?.rendered &&
        rendered &&
        previous.rendered.chart === rendered.chart &&
        previous.rendered.theme === rendered.theme
      ) {
        const { x, y } = previous.instance.getPan();
        startViewport = { startX: x, startY: y, startScale: previous.instance.getScale() };
      }
      target.panzoom = null;
      panzoomRef.current = null;
      destroyPanzoom(previous);
      if (svgElement?.namespaceURI !== 'http://www.w3.org/2000/svg') return;
      const viewBox = (svgElement as Partial<SVGSVGElement>).viewBox?.baseVal;
      if (viewBox && viewBox.width > 0) svgElement.style.maxWidth = `${viewBox.width}px`;
      loadPanzoom()
        .then((Panzoom) => {
          if (disposed || canvas !== target) return;
          if (container.querySelector('svg') !== svgElement) return;
          if (target.panzoom?.target === svgElement) return;
          destroyPanzoom(target.panzoom);
          const instance = Panzoom(svgElement, {
            ...DEFAULT_PANZOOM_VIEWPORT,
            startScale: startViewport.startScale,
            canvas: true,
            cursor: 'default',
            maxScale: Math.max(MERMAID_ZOOM_MAX, startViewport.startScale),
            minScale: MERMAID_ZOOM_MIN,
            noBind: true,
            relative: true,
            step: MERMAID_ZOOM_STEP,
            touchAction: 'auto',
          });
          if (startViewport.startX !== 0 || startViewport.startY !== 0) {
            instance.pan(startViewport.startX, startViewport.startY, {
              animate: false,
              force: true,
              relative: false,
            });
          }
          let nominalMaxScale = MERMAID_ZOOM_MAX;
          const refreshMaxScale = () => {
            instance.setOptions({ maxScale: Math.max(nominalMaxScale, instance.getScale()) });
          };
          function withCurrentMaxScale<Args extends unknown[], Result>(
            zoom: (...args: Args) => Result,
          ) {
            return (...args: Args): Result => {
              refreshMaxScale();
              return zoom.apply(instance, args);
            };
          }
          const controls: PanzoomObject = {
            ...instance,
            zoomIn: withCurrentMaxScale(instance.zoomIn),
            zoomOut: withCurrentMaxScale(instance.zoomOut),
            zoomWithWheel: withCurrentMaxScale(instance.zoomWithWheel),
            reset: withCurrentMaxScale(instance.reset),
          };
          const panzoom: MermaidPanzoom = {
            instance,
            controls,
            target: svgElement,
            rendered,
            maxScaleObserver: null,
          };
          target.panzoom = panzoom;
          panzoomRef.current = controls;
          setPanzoomFailed(false);
          try {
            if (viewBox && viewBox.width > 0) {
              const vbW = viewBox.width;
              const applyMaxScale = (width: number) => {
                if (target.panzoom !== panzoom) return;
                if (width <= 0) return;
                try {
                  nominalMaxScale = compensatedMaxScale(width, vbW);
                  refreshMaxScale();
                } catch (err) {
                  console.warn('[Mermaid] maxScale compensation failed:', err);
                }
              };
              applyMaxScale(svgElement.getBoundingClientRect().width);
              if (typeof ResizeObserver !== 'undefined') {
                const ro = new ResizeObserver((entries) => {
                  const width = entries[0]?.contentRect.width ?? 0;
                  applyMaxScale(width);
                });
                ro.observe(svgElement);
                panzoom.maxScaleObserver = ro;
              }
            }
          } catch (err) {
            console.warn('[Mermaid] maxScale observer setup failed:', err);
          }
        })
        .catch((err) => {
          console.warn('[Mermaid] panzoom setup failed:', err);
          if (!disposed) setPanzoomFailed(true);
        });
    };

    function bind(target: MermaidCanvas): void {
      canvas = target;
      activeCanvasRef.current = target;
      panzoomRef.current = target.panzoom?.controls ?? null;
      offs.push(
        target.editor.on('change', ({ code, edits, origin }) => {
          if (origin === 'external') return;
          const committedChart = commitChartSource(code, edits);
          if (committedChart !== undefined && committedChart !== target.editor.code) {
            target.editor.setCode(committedChart, 'external');
          }
        }),
        target.view.on('render', ({ ok, error }) => {
          if (disposed) return;
          coldLayout.current?.finish(container ?? undefined);
          finishAdmission?.();
          if (ok) {
            hasRendered = true;
            setState(READY_STATE);
            attachPanzoom(target);
          } else if (hasRendered) {
            return;
          } else if (error && isChunkLoadMessage(error)) {
            console.warn('[Mermaid] diagram type failed to load:', error);
            setState({ status: 'stale-chunk' });
          } else {
            setState({ status: 'error', error: error ?? '' });
          }
        }),
      );
    }

    if (editBindingRef.current || fullScreen) {
      const onWheel = (e: WheelEvent) => {
        const pz = panzoomRef.current;
        if (!pz) return;
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          pz.zoomWithWheel(e);
          return;
        }
        e.preventDefault();
        const scale = typeof pz.getScale === 'function' ? pz.getScale() : 1;
        const denom = scale > 0 ? scale : 1;
        pz.pan(-e.deltaX / denom, -e.deltaY / denom, { relative: true });
      };
      container.addEventListener('wheel', onWheel, { passive: false });
      offs.push(() => container.removeEventListener('wheel', onWheel));
    }

    const parked = canvasPark?.reclaim(container);
    if (parked) {
      hasRendered = true;
      bind(parked);
      setState(READY_STATE);
      if ((parked.panzoom?.target ?? null) !== container.querySelector('svg'))
        attachPanzoom(parked);
    } else {
      setState({ status: 'rendering' });
      const layout =
        inline || standalone
          ? registerFirstLayout(inline ? container.ownerDocument : container)
          : null;
      coldLayout.current = layout;
      const start = () => {
        void loadPanzoom().catch(() => undefined);
        Promise.all([loadMermaid(container.ownerDocument), loadWysiwyg(), layout?.prepare()])
          .then(([mermaid, [core, dom]]) => {
            if (disposed) return;
            const editor = new core.MermaidWysiwygEditor({ code: chartRef.current });
            const canvasColorMode = colorModeRef.current;
            const { renderer, resolveInstalledRender } = trackMermaidRenderInputs(
              layout ? layout.renderer(mermaid) : mermaid,
              container,
            );
            const view = new dom.MermaidCanvasView({
              editor,
              container,
              mermaid: renderer,
              mermaidConfig: mermaidConfigFor(canvasColorMode),
              readOnly: !canEditRef.current,
              accentColor: 'var(--ring)',
            });
            bind({
              editor,
              view,
              colorMode: canvasColorMode,
              resolveInstalledRender,
              panzoom: null,
            });
          })
          .catch((err) => {
            if (disposed) return;
            layout?.finish();
            finishAdmission?.();
            loadFailedRef.current = true;
            if (err instanceof MermaidResourceLoadError || isChunkLoadError(err)) {
              console.warn('[Mermaid] diagram renderer failed to load:', err);
              setState({ status: 'stale-chunk' });
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            setState({ status: 'error', error: msg });
          });
      };
      const shell = shellRef.current;
      if (inline && shell) finishAdmission = scheduleInlineMermaid(shell, start);
      else start();
    }

    return () => {
      disposed = true;
      coldLayout.current?.finish();
      coldLayout.current = null;
      finishAdmission?.();
      for (const off of offs) off();
      activeCanvasRef.current = null;
      panzoomRef.current = null;
      if (!canvas) return;
      if (!canvasPark || !hasRendered || !keepWhenHidden) {
        destroyMermaidCanvas(canvas);
        return;
      }
      canvasPark.park(container, canvas);
    };
  }, [hasChart, loadAttempt, canvasPark, fullScreen, inline, standalone]);

  useLayoutEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || !coldLayout.current?.cold) return;
    const changed = chart !== canvas.editor.code;
    if (changed) canvas.editor.setCode(chart, 'external');
    if (canvas.colorMode !== colorMode) {
      canvas.colorMode = colorMode;
      canvas.view.setMermaidConfig(mermaidConfigFor(colorMode));
    } else if (changed) void canvas.view.render();
  }, [chart, colorMode]);

  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (canvas && chart !== canvas.editor.code) {
      canvas.editor.setCode(chart, 'external');
    } else if (!canvas && loadFailedRef.current && chart.trim()) {
      loadFailedRef.current = false;
      setLoadAttempt((n) => n + 1);
    }
  }, [chart]);

  useEffect(() => {
    activeCanvasRef.current?.view.setReadOnly(!canEdit);
  }, [canEdit]);

  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || canvas.colorMode === colorMode) return;
    canvas.colorMode = colorMode;
    canvas.view.setMermaidConfig(mermaidConfigFor(colorMode));
  }, [colorMode]);

  useEffect(() => {
    const container = canvasRef.current;
    if (!container || !canEdit || !hasChart) return;
    const stop = (e: Event) => {
      if (fullScreen && e instanceof KeyboardEvent && e.type === 'keydown' && e.key === 'Escape')
        return;
      e.stopPropagation();
    };
    const cancelLabelCloseRequest = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && e.target instanceof HTMLElement && e.target.isContentEditable)
        e.preventDefault();
    };
    if (fullScreen) container.addEventListener('keydown', cancelLabelCloseRequest, true);
    for (const type of CANVAS_CONTAINED_EVENTS) container.addEventListener(type, stop);
    return () => {
      if (fullScreen) container.removeEventListener('keydown', cancelLabelCloseRequest, true);
      for (const type of CANVAS_CONTAINED_EVENTS) container.removeEventListener(type, stop);
    };
  }, [canEdit, hasChart, fullScreen]);

  const claimsHistoryShortcuts = editBinding?.onHistoryShortcut !== undefined;
  useEffect(() => {
    const canvasHost = canvasRef.current?.parentElement;
    if (!canvasHost || !claimsHistoryShortcuts || !hasChart) return;
    const claim = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const target = e.target;
      if (!(target instanceof HTMLElement) || !canvasRef.current?.contains(target)) return;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        return;
      e.preventDefault();
      e.stopPropagation();
      editBindingRef.current?.onHistoryShortcut?.(e.shiftKey ? 'redo' : 'undo');
    };
    canvasHost.addEventListener('keydown', claim, true);
    return () => canvasHost.removeEventListener('keydown', claim, true);
  }, [claimsHistoryShortcuts, hasChart]);

  if (!hasChart) {
    return (
      <div
        className={cn(
          'mermaid mermaid-placeholder flex min-h-16 w-full items-center justify-center rounded-md border border-dashed border-border/60 bg-muted/10 px-3 py-6 text-sm text-muted-foreground',
          className,
        )}
        data-component-type="mermaid"
      >
        <span className="mermaid-empty">
          <Trans>Empty diagram</Trans>
        </span>
      </div>
    );
  }

  const showCanvas = state.status === 'ready';
  const failed = state.status === 'error' || state.status === 'stale-chunk';

  return (
    <div
      ref={shellRef}
      className={cn(
        'mermaid',
        inline && state.status === 'rendering' && 'grid min-h-64 place-items-center',
        showCanvas &&
          'mermaid-ready flex h-full min-h-64 w-full overflow-hidden rounded-md border border-border/60 bg-background',
        failed && 'mermaid-error',
        state.status === 'rendering' && 'mermaid-rendering',
        className,
      )}
      data-component-type="mermaid"
      title={state.status === 'error' ? state.error : undefined}
    >
      {inline && state.status === 'rendering' && (
        <span className="text-sm text-muted-foreground" contentEditable={false}>
          <Trans>Loading preview</Trans>
        </span>
      )}
      {failed && (
        <>
          <div
            role="alert"
            className="mermaid-error-message mb-2 flex items-start gap-2 rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12px] text-destructive"
          >
            <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden />
            <div className="min-w-0">
              {state.status === 'error' ? (
                <>
                  <div className="font-medium">
                    <Trans>Mermaid diagram failed to render.</Trans>
                  </div>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] opacity-90">
                    {state.error}
                  </pre>
                </>
              ) : (
                <StaleChunkNotice />
              )}
            </div>
          </div>
          <pre className="mermaid-error-source">{chart}</pre>
        </>
      )}
      <div
        contentEditable={false}
        className={cn(
          'relative min-h-0 flex-1 overflow-hidden bg-muted/20',
          showCanvas ? 'flex' : 'hidden',
        )}
      >
        <div ref={canvasRef} className="ok-mermaid-svg flex min-h-0 flex-1" />
        {showCanvas && (
          <PanzoomControls
            panzoomRef={panzoomRef}
            label={t`Mermaid diagram controls`}
            testId="mermaid-actions"
            onExpand={onExpand}
            unavailable={panzoomFailed}
          />
        )}
      </div>
    </div>
  );
}

function StaleChunkNotice() {
  const copy = chunkLoadCopy();
  return (
    <>
      <div className="font-medium">{copy.title}</div>
      <p className="mt-1 text-muted-foreground">{copy.summary}</p>
      <Button size="sm" variant="outline" className="mt-2" onClick={() => window.location.reload()}>
        <Trans>Reload</Trans>
      </Button>
    </>
  );
}

export function MermaidLightbox({
  chart,
  open,
  onOpenChange,
}: {
  chart: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const host = useJsxComponentHost();
  const canEdit = useEditorTakesEdits(host?.editor);
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent
        className="h-[calc(100dvh-5rem)] w-[calc(100dvw-5rem)] max-sm:h-[calc(100dvh-2rem)] max-sm:w-[calc(100dvw-1rem)] max-w-none gap-0 p-2 pt-10 duration-200 sm:max-w-none"
        style={{ '--tw-enter-scale': '0.92', '--tw-exit-scale': '0.92' } as React.CSSProperties}
      >
        <DialogTitle className="sr-only">{t`Mermaid diagram`}</DialogTitle>
        {canEdit ? null : (
          <span className="absolute top-2 left-3 flex h-7 items-center text-xs text-muted-foreground">
            {t`View only`}
          </span>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <MermaidView chart={chart} fullScreen className="min-h-0" />
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function PanzoomControls({
  panzoomRef,
  label,
  testId,
  onExpand,
  unavailable,
}: {
  panzoomRef: React.RefObject<PanzoomObject | null>;
  label: string;
  testId: string;
  onExpand?: () => void;
  unavailable?: boolean;
}) {
  const { t } = useLingui();
  const reducedMotion = useReducedMotion();
  const panButtonProps = { ...buttonProps, disabled: unavailable };
  const labels = {
    zoomIn: t`Zoom in`,
    zoomOut: t`Zoom out`,
    reset: t`Reset view`,
    panUp: t`Pan up`,
    panDown: t`Pan down`,
    panLeft: t`Pan left`,
    panRight: t`Pan right`,
    expand: t`Expand diagram`,
    toolbar: label,
  } as const;

  const panBy = (x: number, y: number) => {
    panzoomRef.current?.pan(x, y, {
      animate: !reducedMotion,
      duration: MERMAID_PAN_ANIMATE_MS,
      easing: MERMAID_PAN_EASING,
      relative: true,
    });
  };

  return (
    <div
      className={cn(
        'absolute right-3 bottom-3 grid grid-cols-3 gap-1',
        onExpand && 'max-sm:pointer-coarse:flex max-sm:pointer-coarse:*:not-first:hidden',
      )}
      data-testid={testId}
      role="toolbar"
      aria-label={labels.toolbar}
    >
      {onExpand ? (
        <Button
          {...buttonProps}
          title={labels.expand}
          aria-label={labels.expand}
          onClick={onExpand}
        >
          <Maximize2 className="size-4" aria-hidden="true" />
        </Button>
      ) : (
        <span aria-hidden="true" />
      )}
      <Button
        {...panButtonProps}
        title={labels.panUp}
        aria-label={labels.panUp}
        onClick={() => panBy(0, MERMAID_PAN_STEP)}
      >
        <ArrowUp className="size-4" aria-hidden="true" />
      </Button>
      <Button
        {...panButtonProps}
        title={labels.zoomIn}
        aria-label={labels.zoomIn}
        onClick={() => panzoomRef.current?.zoomIn()}
      >
        <ZoomIn className="size-4" aria-hidden="true" />
      </Button>
      <Button
        {...panButtonProps}
        title={labels.panLeft}
        aria-label={labels.panLeft}
        onClick={() => panBy(MERMAID_PAN_STEP, 0)}
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
      </Button>
      <Button
        {...panButtonProps}
        title={labels.reset}
        aria-label={labels.reset}
        onClick={() => panzoomRef.current?.reset({ ...DEFAULT_PANZOOM_VIEWPORT, relative: false })}
      >
        <RefreshCcw className="size-4" aria-hidden="true" />
      </Button>
      <Button
        {...panButtonProps}
        title={labels.panRight}
        aria-label={labels.panRight}
        onClick={() => panBy(-MERMAID_PAN_STEP, 0)}
      >
        <ArrowRight className="size-4" aria-hidden="true" />
      </Button>
      <span aria-hidden="true" />
      <Button
        {...panButtonProps}
        title={labels.panDown}
        aria-label={labels.panDown}
        onClick={() => panBy(0, -MERMAID_PAN_STEP)}
      >
        <ArrowDown className="size-4" aria-hidden="true" />
      </Button>
      <Button
        {...panButtonProps}
        title={labels.zoomOut}
        aria-label={labels.zoomOut}
        onClick={() => panzoomRef.current?.zoomOut()}
      >
        <ZoomOut className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}
