import type { PanzoomObject } from '@panzoom/panzoom';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const renderGraph = (id: string, width = 100) => ({
  svg: `<svg id="${id}" viewBox="0 0 ${width} 100"><g><text>Graph</text></g></svg>`,
});
const renderMermaid = vi.fn(async (id: string, _chart: string) => renderGraph(id));
const initializeMermaid = vi.fn(() => {});

vi.doMock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const loadMermaid = async () => ({ initialize: initializeMermaid, render: renderMermaid });
  return { ...actual, loadMermaid, loadMermaidInstance: loadMermaid };
});

type MockPanzoomInstance = {
  element: SVGElement;
  zoomIn: ReturnType<typeof vi.fn>;
  zoomOut: ReturnType<typeof vi.fn>;
  pan: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  zoomWithWheel: ReturnType<typeof vi.fn>;
  getPan: ReturnType<typeof vi.fn>;
  getScale: ReturnType<typeof vi.fn>;
  setOptions: ReturnType<typeof vi.fn>;
};
type MockPanzoomOptions = {
  cursor?: string;
  noBind?: boolean;
  startScale?: number;
  touchAction?: string;
};

const panzoomInstances: MockPanzoomInstance[] = [];
const panzoomOptions: MockPanzoomOptions[] = [];
const createPanzoom = vi.fn(
  (element: SVGElement, options?: MockPanzoomOptions): MockPanzoomInstance | PanzoomObject => {
    const instance: MockPanzoomInstance = {
      element,
      zoomIn: vi.fn(() => ({ scale: 1.25 })),
      zoomOut: vi.fn(() => ({ scale: 0.75 })),
      pan: vi.fn(() => ({ x: 0, y: 0, scale: 1 })),
      reset: vi.fn(() => ({ x: 0, y: 0, scale: 1 })),
      destroy: vi.fn(() => {}),
      zoomWithWheel: vi.fn(() => ({ scale: 1 })),
      getPan: vi.fn(() => ({ x: 0, y: 0 })),
      getScale: vi.fn(() => 1),
      setOptions: vi.fn(() => {}),
    };
    panzoomInstances.push(instance);
    panzoomOptions.push(options ?? {});
    return instance;
  },
);

vi.doMock('@panzoom/panzoom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@panzoom/panzoom')>();
  return {
    ...actual,
    default: createPanzoom,
  };
});

const { MermaidLightbox, MermaidView } = await import('./Mermaid');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { ParkingActivity } = await import('@/lib/activity-park');

function renderMermaidView(chart: string) {
  return render(
    <TooltipProvider>
      <MermaidView chart={chart} />
    </TooltipProvider>,
  );
}

async function waitForPanzoomInstance(index = 0) {
  await waitFor(() => {
    expect(panzoomInstances.length).toBeGreaterThan(index);
  });
  return panzoomInstances[index];
}

async function interactWithDisplayedPanzoom(
  interact: (instance: MockPanzoomInstance) => void,
  isReady: () => boolean = () => true,
) {
  return vi.waitUntil(
    async () => {
      const instance = panzoomInstances.findLast(
        ({ element, destroy }) => element.isConnected && destroy.mock.calls.length === 0,
      );
      if (!instance || !isReady()) return undefined;
      interact(instance);
      return instance;
    },
    { message: 'Expected Panzoom for the displayed diagram' },
  );
}

describe('MermaidView controls', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    initializeMermaid.mockClear();
    createPanzoom.mockClear();
    panzoomInstances.length = 0;
    panzoomOptions.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  test('renders toolbar buttons for a ready diagram', async () => {
    renderMermaidView('graph TD; A-->B;');

    for (const label of [
      'Zoom in',
      'Zoom out',
      'Pan up',
      'Pan down',
      'Pan left',
      'Pan right',
      'Reset view',
    ]) {
      expect(await screen.findByRole('button', { name: label })).not.toBeNull();
    }
  });

  test('labels the controls as a toolbar', async () => {
    renderMermaidView('graph TD; A-->B;');

    await waitForPanzoomInstance();

    expect(screen.getByRole('toolbar', { name: 'Mermaid diagram controls' })).not.toBeNull();
  });

  test('toolbar controls call the Panzoom instance', async () => {
    renderMermaidView('graph TD; A-->B;');
    const panzoom = await interactWithDisplayedPanzoom(
      () => {
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
        fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
        fireEvent.click(screen.getByRole('button', { name: 'Reset view' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pan up' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pan down' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pan left' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pan right' }));
      },
      () => screen.queryByRole('toolbar', { name: 'Mermaid diagram controls' }) !== null,
    );

    expect(panzoom.zoomIn.mock.calls.length).toBe(1);
    expect(panzoom.zoomOut.mock.calls.length).toBe(1);
    expect(panzoom.reset.mock.calls.length).toBe(1);
    const panOpts = {
      animate: true,
      duration: 200,
      easing: 'ease-out',
      relative: true,
    };
    expect(panzoom.pan.mock.calls).toEqual([
      [0, 48, panOpts],
      [0, -48, panOpts],
      [48, 0, panOpts],
      [-48, 0, panOpts],
    ]);
  });

  test('keeps pan and zoom when fonts redraw the diagram', async ({ onTestFinished }) => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const { container } = renderMermaidView('graph TD; A-->B;');
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(fontReady).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(1));
    fireEvent.click(screen.getByRole('button', { name: 'Pan right' }));
    const zoomed = await waitFor(() => {
      const { viewport } = readViewport();
      expect(viewport.x).toBeLessThan(0);
      return viewport;
    });

    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport).toEqual(zoomed);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Reset view' }));
    await waitFor(() => expect(readViewport().viewport).toEqual(original.viewport));
  });

  test('keeps viewport when an edit overlaps a font redraw', async ({ onTestFinished }) => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => createPanzoom.mockReset());

    const { MermaidWysiwygEditor } = await import('@visimer/core');
    const setCode = vi.spyOn(MermaidWysiwygEditor.prototype, 'setCode');
    onTestFinished(() => setCode.mockRestore());

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const redraw = Promise.withResolvers<void>();
    onTestFinished(() => {
      renderMermaid.mockReset();
      redraw.resolve();
    });

    const chart = 'graph TD; A-->B;';
    const pendingChart = 'graph TD; A-->';
    const { container, rerender } = renderMermaidView(chart);
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(renderMermaid.mock.calls[0]).toEqual([original.svg.id, chart]);
    expect(fontReady).toHaveBeenCalled();

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await waitFor(() =>
      expect(readViewport().viewport.scale).toBeGreaterThan(original.viewport.scale),
    );
    await page.getByRole('button', { name: 'Pan right' }).click();
    const panned = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(original.viewport.x);
      return viewport;
    });

    renderMermaid.mockImplementationOnce(async (id) => {
      await redraw.promise;
      return renderGraph(id);
    });
    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const [redrawId, redrawChart] = await vi.waitUntil(() => renderMermaid.mock.calls[1]);
    expect(redrawChart).toBe(chart);
    expect(redrawId).not.toBe(original.svg.id);
    expect(readViewport().svg).toBe(original.svg);

    renderMermaid.mockRejectedValueOnce(new Error('invalid mermaid'));
    rerender(
      <TooltipProvider>
        <MermaidView chart={pendingChart} />
      </TooltipProvider>,
    );
    expect(setCode).toHaveBeenCalledWith(pendingChart, 'external');
    expect(setCode.mock.contexts[0]).toHaveProperty('code', pendingChart);
    expect(renderMermaid).toHaveBeenCalledTimes(2);
    expect(readViewport().svg).toBe(original.svg);
    redraw.resolve();

    const replacement = await waitFor(() => {
      const { svg } = readViewport();
      expect(svg.id).toBe(redrawId);
      return svg;
    });
    expect(original.svg.isConnected).toBe(false);
    await expect.element(page.getByText('render error: invalid mermaid')).toBeVisible();
    expect(renderMermaid).toHaveBeenLastCalledWith(expect.any(String), pendingChart);
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(panned);
    });
  });

  test('keeps toolbar input made before replacement startup pan', async ({ onTestFinished }) => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    const schedule = window.setTimeout.bind(window);
    const startupTimers = new Set<number>();
    const heldStartups: Array<{ element: SVGElement; run: () => void }> = [];
    let completedStartup: SVGElement | undefined;
    let holdStartup = false;
    createPanzoom.mockImplementation((element, options) => {
      const hold = holdStartup;
      const timeout = vi
        .spyOn(window, 'setTimeout')
        .mockImplementation((callback, delay, ...args) => {
          if (typeof callback !== 'function') throw new Error('Expected a startup callback');
          const run = () => callback(...args);
          const timer = schedule(() => {
            startupTimers.delete(timer);
            if (hold) {
              heldStartups.push({ element, run });
            } else {
              run();
              completedStartup = element;
            }
          }, delay);
          startupTimers.add(timer);
          return timer;
        });
      try {
        return Panzoom(element, options);
      } finally {
        timeout.mockRestore();
      }
    });
    onTestFinished(() => {
      createPanzoom.mockReset();
      for (const timer of startupTimers) window.clearTimeout(timer);
    });

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const { container } = renderMermaidView('graph TD; A-->B;');
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    await vi.waitFor(() => expect(completedStartup).toBe(original.svg));
    expect(fontReady).toHaveBeenCalled();

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(1));
    await page.getByRole('button', { name: 'Pan right' }).click();
    const inherited = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(0);
      return viewport;
    });

    holdStartup = true;
    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const replacement = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport.scale).toBe(inherited.scale);
      return svg;
    });
    const startup = await vi.waitUntil(() =>
      heldStartups.find(({ element }) => element === replacement),
    );
    expect(original.svg.isConnected).toBe(false);
    expect(heldStartups).toHaveLength(1);

    await page.getByRole('button', { name: 'Reset view' }).click();
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(original.viewport);
    });
    await page.getByRole('button', { name: 'Pan left' }).click();
    const expected = { ...original.viewport, x: original.viewport.x + 48 };
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(expected);
    });

    startup.run();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const { svg, viewport } = readViewport();
    expect(svg).toBe(replacement);
    expect(viewport).toEqual(expected);
  });

  test('zoom in keeps inherited magnification after a narrower redraw', async ({
    onTestFinished,
  }) => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => createPanzoom.mockReset());

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const measurements = new Map<Element, number>();
    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          callback(entries, observer);
          for (const entry of entries) measurements.set(entry.target, entry.contentRect.width);
        });
      }
    };
    onTestFinished(() => {
      window.ResizeObserver = NativeResizeObserver;
    });

    const chart = 'graph TD; A-->B;';
    const hostWidth = 320;
    const wideWidth = 1600;
    const narrowWidth = 200;
    renderMermaid
      .mockImplementationOnce(async (id) => renderGraph(id, wideWidth))
      .mockImplementationOnce(async (id) => renderGraph(id, narrowWidth));
    onTestFinished(() => renderMermaid.mockReset());
    const { container } = render(
      <TooltipProvider>
        <div style={{ width: hostWidth, height: 320 }}>
          <MermaidView chart={chart} />
        </div>
      </TooltipProvider>,
    );
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(fontReady).toHaveBeenCalled();
    expect(renderMermaid).toHaveBeenNthCalledWith(1, original.svg.id, chart);
    expect(original.svg.viewBox.baseVal.width).toBe(wideWidth);
    const firstFit = await vi.waitUntil(() => measurements.get(original.svg));
    expect(firstFit).toBeGreaterThan(0);
    expect(firstFit).toBeLessThanOrEqual(hostWidth);
    expect(firstFit).toBeLessThan(wideWidth);

    const zoomIn = page.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 7; i++) {
      const scale = readViewport().viewport.scale;
      await zoomIn.click();
      await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(scale));
    }
    await page.getByRole('button', { name: 'Pan right' }).click();
    await waitFor(() => expect(readViewport().viewport.x).toBeLessThan(0));
    await page.getByRole('button', { name: 'Pan up' }).click();
    const inherited = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(0);
      expect(viewport.y).toBeGreaterThan(0);
      expect(viewport.scale).toBeGreaterThan(4);
      return viewport;
    });

    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const replacement = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport).toEqual(inherited);
      return svg;
    });
    expect(original.svg.isConnected).toBe(false);
    expect(renderMermaid).toHaveBeenNthCalledWith(2, replacement.id, chart);
    expect(replacement.viewBox.baseVal.width).toBe(narrowWidth);
    const replacementFit = await vi.waitUntil(() => measurements.get(replacement));
    expect(replacementFit).toBeGreaterThan(0);
    const nominalCeiling = Math.max(4, (4 * replacement.viewBox.baseVal.width) / replacementFit);
    expect(inherited.scale).toBeGreaterThan(nominalCeiling);
    expect(readViewport().viewport).toEqual(inherited);

    const zoomApplied = vi.fn();
    replacement.addEventListener('panzoomzoom', zoomApplied, { once: true });
    await zoomIn.click();
    await vi.waitFor(() => expect(zoomApplied).toHaveBeenCalledTimes(1));
    const afterZoom = readViewport();
    expect(afterZoom.svg).toBe(replacement);

    await page.getByRole('button', { name: 'Reset view' }).click();
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(original.viewport);
    });
    expect(
      afterZoom.viewport.scale,
      `Redrawn SVG width ${replacementFit}px of ${narrowWidth}, from ${firstFit}px of ${wideWidth}`,
    ).toBeGreaterThanOrEqual(inherited.scale);
  });

  test('honors prefers-reduced-motion by skipping the pan animation', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('reduce'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      renderMermaidView('graph TD; A-->B;');
      const panzoom = await interactWithDisplayedPanzoom(
        () => {
          fireEvent.click(screen.getByRole('button', { name: 'Pan up' }));
        },
        () => screen.queryByRole('toolbar', { name: 'Mermaid diagram controls' }) !== null,
      );
      expect(panzoom.pan.mock.calls[0]?.[2]).toEqual({
        animate: false,
        duration: 200,
        easing: 'ease-out',
        relative: true,
      });
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  test('does not register wheel zoom listeners inside the diagram', async () => {
    const originalAddEventListener = EventTarget.prototype.addEventListener;
    const addEventListenerCalls: Array<{ target: EventTarget; type: string }> = [];
    EventTarget.prototype.addEventListener = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions | boolean,
    ) {
      addEventListenerCalls.push({ target: this, type });
      return originalAddEventListener.call(this, type, listener, options);
    };

    try {
      renderMermaidView('graph TD; A-->B;');

      await waitForPanzoomInstance();

      const mermaidWheelListeners = addEventListenerCalls.filter(
        ({ target, type }) =>
          type === 'wheel' &&
          target instanceof Element &&
          target.closest('[data-component-type="mermaid"]'),
      );
      expect(mermaidWheelListeners).toHaveLength(0);
    } finally {
      EventTarget.prototype.addEventListener = originalAddEventListener;
    }
  });

  test('logs when Panzoom setup fails', async () => {
    const originalWarn = console.warn;
    const warn = vi.fn(() => {});
    console.warn = warn;
    createPanzoom.mockImplementationOnce(() => {
      throw new Error('panzoom unavailable');
    });

    try {
      renderMermaidView('graph TD; A-->B;');

      await waitFor(() => {
        expect(warn.mock.calls.length).toBe(1);
      });
      expect(warn.mock.calls[0]?.[0]).toBe('[Mermaid] panzoom setup failed:');
      expect(warn.mock.calls[0]?.[1]).toBeInstanceOf(Error);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('does not bind pointer drag gestures to the diagram', async () => {
    renderMermaidView('graph TD; A-->B;');

    await waitForPanzoomInstance();

    expect(panzoomOptions[0]?.noBind).toBe(true);
    expect(panzoomOptions[0]?.cursor).toBe('default');
    expect(panzoomOptions[0]?.touchAction).toBe('auto');
  });

  test('standalone .mmd binding wires two-finger wheel to pan and ctrl/meta+wheel to zoom', async () => {
    const editBinding = { canEdit: true, commitChart: vi.fn() };
    const { container } = render(
      <TooltipProvider>
        <MermaidView chart="graph TD; A-->B;" editBinding={editBinding} />
      </TooltipProvider>,
    );

    const scroller = container.querySelector('.ok-mermaid-svg') as HTMLElement;
    expect(scroller).not.toBeNull();

    const trackpad = new WheelEvent('wheel', {
      deltaX: 30,
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    });
    await interactWithDisplayedPanzoom((panzoom) => {
      scroller.dispatchEvent(trackpad);
      expect(panzoom.pan).toHaveBeenCalledWith(-30, -40, { relative: true });
      expect(panzoom.zoomWithWheel).not.toHaveBeenCalled();
      expect(trackpad.defaultPrevented).toBe(true);

      panzoom.pan.mockClear();
      panzoom.getScale.mockReturnValueOnce(2);
      const scaled = new WheelEvent('wheel', {
        deltaX: 60,
        deltaY: 0,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(scaled);
      expect(panzoom.pan).toHaveBeenCalledWith(-30, -0, { relative: true });

      const zoom = new WheelEvent('wheel', {
        deltaY: -10,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(zoom);
      expect(panzoom.zoomWithWheel).toHaveBeenCalledWith(zoom);
      expect(zoom.defaultPrevented).toBe(true);

      panzoom.zoomWithWheel.mockClear();
      const cmdZoom = new WheelEvent('wheel', {
        deltaY: -10,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(cmdZoom);
      expect(panzoom.zoomWithWheel).toHaveBeenCalledWith(cmdZoom);
      expect(cmdZoom.defaultPrevented).toBe(true);
    });
  });

  test('standalone wheel listener does not accumulate across re-renders', async () => {
    const editBinding = { canEdit: true, commitChart: vi.fn() };
    const { container, rerender } = render(
      <TooltipProvider>
        <MermaidView chart="graph TD; A-->B;" editBinding={editBinding} />
      </TooltipProvider>,
    );
    const first = await waitForPanzoomInstance();

    rerender(
      <TooltipProvider>
        <MermaidView chart="graph TD; B-->C;" editBinding={editBinding} />
      </TooltipProvider>,
    );
    await waitFor(() => {
      expect(panzoomInstances.length).toBe(2);
      expect(first.destroy.mock.calls.length).toBe(1);
    });
    const current = panzoomInstances[1];

    const scroller = container.querySelector('.ok-mermaid-svg') as HTMLElement;
    const wheel = new WheelEvent('wheel', {
      deltaX: 10,
      deltaY: 20,
      bubbles: true,
      cancelable: true,
    });
    scroller.dispatchEvent(wheel);
    expect(current.pan.mock.calls.length).toBe(1);
    expect(first.pan.mock.calls.length).toBe(0);
  });

  test('re-rendering with a different chart destroys the old Panzoom instance', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <MermaidView chart="graph TD; A-->B;" />
      </TooltipProvider>,
    );
    const firstPanzoom = await waitForPanzoomInstance();
    firstPanzoom.getPan.mockReturnValue({ x: -24, y: 16 });
    firstPanzoom.getScale.mockReturnValue(1.5);

    rerender(
      <TooltipProvider>
        <MermaidView chart="graph TD; B-->C;" />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(firstPanzoom.destroy.mock.calls.length).toBe(1);
      expect(panzoomInstances.length).toBe(2);
    });

    expect(panzoomOptions[1].startScale).toBe(1);
    expect(panzoomInstances[1].pan).not.toHaveBeenCalled();
  });

  test('ready diagram fills its preview host', async () => {
    const { container } = renderMermaidView('graph TD; A-->B;');

    await waitForPanzoomInstance();

    const root = container.querySelector<HTMLElement>('[data-component-type="mermaid"]');
    const svgHost = container.querySelector<HTMLElement>('.ok-mermaid-svg');
    const stage = svgHost?.parentElement;
    expect(root?.className).toContain('h-full');
    expect(root?.className).toContain('w-full');
    expect(svgHost?.className).toContain('flex-1');
    expect(stage?.className).not.toContain('p-4');
  });

  test('action cluster is compact and anchored bottom-right', async () => {
    const { container } = renderMermaidView('graph TD; A-->B;');

    await waitForPanzoomInstance();

    const cluster = screen.getByTestId('mermaid-actions');
    const resetButton = screen.getByRole('button', { name: 'Reset view' });
    const resetIcon = resetButton.querySelector('svg');
    expect(cluster?.className).toContain('right-3');
    expect(cluster?.className).toContain('bottom-3');
    expect(resetButton.getAttribute('data-size')).toBe('icon-sm');
    expect(resetIcon?.classList).toContain('size-4');
    expect(container.querySelector('.top-1\\/2')).toBeNull();
  });

  test('error state does not render toolbar controls', async () => {
    renderMermaid.mockImplementationOnce(async () => {
      throw new Error('invalid mermaid');
    });

    renderMermaidView('graph TD; A-->');

    expect(await screen.findByRole('alert')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
  });
});

describe('MermaidView expand control', () => {
  test('renders only when a host passes onExpand, and forwards the click', async () => {
    const onExpand = vi.fn(() => {});
    render(
      <TooltipProvider>
        <MermaidView chart="graph TD; A-->B;" onExpand={onExpand} />
      </TooltipProvider>,
    );
    await waitForPanzoomInstance();

    fireEvent.click(screen.getByRole('button', { name: 'Expand diagram' }));
    expect(onExpand).toHaveBeenCalledTimes(1);
  });

  test('is absent when no host opts in', async () => {
    renderMermaidView('graph TD; A-->B;');
    await waitForPanzoomInstance();

    expect(screen.queryByRole('button', { name: 'Expand diagram' })).toBeNull();
  });
});

describe('MermaidLightbox', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    createPanzoom.mockClear();
    panzoomInstances.length = 0;
    panzoomOptions.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  test('hosts a complete toolbar, a view-only cue, and no expand control', async () => {
    render(
      <TooltipProvider>
        <MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={() => {}} />
      </TooltipProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Mermaid diagram' });
    await waitForPanzoomInstance();
    expect(
      within(dialog).getByRole('toolbar', { name: 'Mermaid diagram controls' }),
    ).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Expand diagram' })).toBeNull();
    expect(within(dialog).getByText('View only')).not.toBeNull();
  });

  test('a chart edit while open reaches the canvas', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={() => {}} />
      </TooltipProvider>,
    );
    await waitForPanzoomInstance();

    rerender(
      <TooltipProvider>
        <MermaidLightbox chart="graph TD; C-->D;" open onOpenChange={() => {}} />
      </TooltipProvider>,
    );

    await waitFor(() => {
      const charts = renderMermaid.mock.calls.map((call) => call[1]);
      expect(charts.some((chart) => chart.includes('C-->D'))).toBe(true);
    });
  });

  test('the close control reports through onOpenChange and closing tears the canvas down', async () => {
    const onOpenChange = vi.fn((_open: boolean) => {});
    const { rerender } = render(
      <TooltipProvider>
        <MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={onOpenChange} />
      </TooltipProvider>,
    );
    await screen.findByRole('dialog', { name: 'Mermaid diagram' });
    const panzoom = await waitForPanzoomInstance();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);

    rerender(
      <TooltipProvider>
        <MermaidLightbox chart="graph TD; A-->B;" open={false} onOpenChange={onOpenChange} />
      </TooltipProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(panzoom.destroy.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('MermaidView editBinding (standalone .mmd path)', () => {
  test('renders an editable diagram with no JSX host when an editBinding is supplied', async () => {
    let committed: string | null = null;
    render(
      <TooltipProvider>
        <MermaidView
          chart="graph TD; A-->B;"
          editBinding={{
            canEdit: true,
            commitChart: (next) => {
              committed = next;
            },
          }}
        />
      </TooltipProvider>,
    );
    expect(await screen.findByRole('toolbar')).toBeDefined();
    expect(committed).toBeNull();
  });
});

function TabHost({
  visible,
  chart,
  diagram = true,
}: {
  visible: boolean;
  chart: string;
  diagram?: boolean;
}) {
  return (
    <StrictMode>
      <TooltipProvider>
        <ParkingActivity visible={visible}>
          {diagram && <MermaidView chart={chart} />}
        </ParkingActivity>
      </TooltipProvider>
    </StrictMode>
  );
}

type Tab = 'diagram' | 'notes';

function TabStrip({ order, visible }: { order: Tab[]; visible: Tab }) {
  return (
    <StrictMode>
      <TooltipProvider>
        {order.map((tab) => (
          <ParkingActivity key={tab} visible={tab === visible}>
            {tab === 'diagram' ? <MermaidView chart="graph TD; A-->B;" /> : <p>Notes</p>}
          </ParkingActivity>
        ))}
      </TooltipProvider>
    </StrictMode>
  );
}

async function nextUserEvent(): Promise<void> {
  await act(async () => {});
}

function trackDocumentPointerdownListeners() {
  const live = new Set<EventListenerOrEventListenerObject>();
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  const spies = [
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'pointerdown' && listener) live.add(listener);
      add(type, listener, options);
    }),
    vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'pointerdown' && listener) live.delete(listener);
      remove(type, listener, options);
    }),
  ];
  return {
    count: () => live.size,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

async function readyDiagram(container: HTMLElement): Promise<Element> {
  const selector = '[data-component-type="mermaid"].mermaid-ready .mw-svg-host svg';
  await waitFor(() => {
    expect(container.querySelector(selector)).not.toBeNull();
  });
  const svg = container.querySelector(selector);
  if (!svg) throw new Error('the diagram never became ready');
  return svg;
}

describe('MermaidView in a tab that is hidden and shown again', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    initializeMermaid.mockClear();
    panzoomInstances.length = 0;
    document.documentElement.classList.remove('dark');
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
  });

  test('shows the diagram it already rendered instead of rendering it again', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    const rendered = await readyDiagram(container);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} />);

    expect(await readyDiagram(container)).toBe(rendered);
  });

  test('shows the diagram it already rendered when switching tabs reorders them', async () => {
    const { container, rerender } = render(
      <TabStrip order={['diagram', 'notes']} visible="diagram" />,
    );
    const rendered = await readyDiagram(container);

    rerender(<TabStrip order={['notes', 'diagram']} visible="notes" />);
    await nextUserEvent();
    rerender(<TabStrip order={['diagram', 'notes']} visible="diagram" />);

    expect(await readyDiagram(container)).toBe(rendered);
  });

  test('renders the chart that changed while the tab was hidden', async () => {
    const { container, rerender } = render(<TabHost visible chart="graph TD; A-->B;" />);
    await readyDiagram(container);

    rerender(<TabHost visible={false} chart="graph TD; A-->B;" />);
    rerender(<TabHost visible={false} chart="graph TD; C-->D;" />);
    rerender(<TabHost visible chart="graph TD; C-->D;" />);

    await waitFor(() => {
      const charts = renderMermaid.mock.calls.map((call) => call[1]);
      expect(charts.some((chart) => chart.includes('C-->D'))).toBe(true);
    });
  });

  test('switches to the theme chosen while the tab was hidden', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    const rendersBefore = renderMermaid.mock.calls.length;

    rerender(<TabHost visible={false} chart={chart} />);
    document.documentElement.classList.add('dark');
    rerender(<TabHost visible chart={chart} />);

    await waitFor(() => {
      expect(renderMermaid.mock.calls.length).toBeGreaterThan(rendersBefore);
    });
    expect(initializeMermaid).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' }));
  });

  test('the toolbar still pans and zooms the diagram after the tab is shown again', async () => {
    const chart = 'graph TD; A-->B;';
    const { rerender } = render(<TabHost visible chart={chart} />);
    const kept = await waitForPanzoomInstance();

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Zoom in' }));

    expect(kept.zoomIn).toHaveBeenCalledTimes(1);
    expect(panzoomInstances).toEqual([kept]);
  });
});

describe('MermaidView removed for good', () => {
  let listeners: ReturnType<typeof trackDocumentPointerdownListeners>;

  beforeEach(() => {
    renderMermaid.mockClear();
    panzoomInstances.length = 0;
    listeners = trackDocumentPointerdownListeners();
  });

  afterEach(() => {
    cleanup();
    listeners.restore();
  });

  test('stops listening to the document once unmounted', async () => {
    const { container, unmount } = renderMermaidView('graph TD; A-->B;');
    await readyDiagram(container);
    expect(listeners.count()).toBe(1);

    unmount();

    expect(listeners.count()).toBe(0);
  });

  test('stops listening to the document once its hidden tab closes', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender, unmount } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    expect(listeners.count()).toBe(1);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    expect(listeners.count()).toBe(1);
    unmount();

    await waitFor(() => {
      expect(listeners.count()).toBe(0);
    });
  });

  test('stops listening to the document once removed from a hidden tab that is shown again', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    expect(listeners.count()).toBe(1);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    expect(listeners.count()).toBe(1);
    rerender(<TabHost visible={false} chart={chart} diagram={false} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} diagram={false} />);

    expect(listeners.count()).toBe(0);
  });

  test('keeps only the restored diagram listening after its chart is cleared and restored', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    expect(listeners.count()).toBe(1);

    rerender(<TabHost visible chart="" />);
    await waitFor(() => {
      expect(listeners.count()).toBe(0);
    });
    rerender(<TabHost visible chart={chart} />);
    await readyDiagram(container);

    expect(listeners.count()).toBe(1);
  });
});
