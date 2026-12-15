import { cleanup, waitFor } from '@testing-library/react';
import { type Ref, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

interface CapturedForceGraphProps {
  ref?: Ref<unknown>;
  width?: number;
  height?: number;
  warmupTicks?: number;
  cooldownTicks?: number;
  graphData: {
    nodes: Array<Record<string, unknown>>;
    links: Array<Record<string, unknown>>;
  };
  onEngineTick?: () => void;
  onEngineStop?: () => void;
  nodeCanvasObject?: (
    node: Record<string, unknown>,
    ctx: CanvasRenderingContext2D,
    globalScale: number,
  ) => void;
  linkColor?: (link: Record<string, unknown>) => string;
  onRenderFramePost?: (ctx: CanvasRenderingContext2D, globalScale: number) => void;
}

const centerAtSpy = vi.fn();
const zoomSpy = vi.fn((level?: number) => (level === undefined ? 1 : undefined));
let latestProps: CapturedForceGraphProps | null = null;
let screenCoordsFor = (x: number, y: number) => ({ x: x + 200, y: y + 200 });
const startPositions = new Map([
  ['notes', { x: 40, y: 60 }],
  ['elsewhere', { x: 120, y: 90 }],
]);

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes.md', 'elsewhere.md']) }),
}));
vi.mock('react-force-graph-2d', () => ({
  default: function FakeForceGraph2D({ ref, ...props }: CapturedForceGraphProps) {
    latestProps = props;
    for (const node of props.graphData.nodes)
      if (node.x === undefined) Object.assign(node, startPositions.get(String(node.id)));
    useImperativeHandle(ref, () => ({
      centerAt: centerAtSpy,
      zoom: zoomSpy,
      graph2ScreenCoords: (x: number, y: number) => screenCoordsFor(x, y),
    }));
    return null;
  },
}));

const { GraphView } = await import('./GraphView');

const documentNode = (key: string, title: string, id: string) => ({
  key,
  kind: 'document',
  target: `${key}.md`,
  id,
  path: `${key}.md`,
  title,
  anchor: null,
  cluster: null,
  category: null,
  tags: [],
  managed: false,
});

const GRAPH_BODY = {
  nodes: [
    documentNode('notes', 'Notes', '00000000-0000-4000-8000-0000000000c1'),
    documentNode('elsewhere', 'Elsewhere', '00000000-0000-4000-8000-0000000000c2'),
  ],
  links: [{ from: 'notes', to: 'elsewhere' }],
  truncated: false,
};

async function setReducedMotion(value: 'reduce' | 'no-preference'): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function recordingCanvasContext() {
  const alphas: number[] = [];
  const texts: string[] = [];
  let currentAlpha = 1;
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(() => {
      alphas.push(currentAlpha);
    }),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn((text: string) => {
      texts.push(text);
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'center',
    textBaseline: 'top',
    get globalAlpha() {
      return currentAlpha;
    },
    set globalAlpha(value: number) {
      currentAlpha = value;
    },
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    alphas,
    texts,
  };
}

beforeEach(() => {
  latestProps = null;
  screenCoordsFor = (x: number, y: number) => ({ x: x + 200, y: y + 200 });
  centerAtSpy.mockClear();
  zoomSpy.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      brainApiRoute(input) === 'links/graph'
        ? Response.json(GRAPH_BODY)
        : new Response(null, { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('GraphView reduced motion', () => {
  test('skips physics animation, focuses and zooms immediately even when centered, and bypasses birth transitions under reduced motion', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setReducedMotion('reduce');

    const pendingGraph = Promise.withResolvers<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) =>
        brainApiRoute(input) === 'links/graph'
          ? pendingGraph.promise.then(() => Response.json(GRAPH_BODY))
          : Promise.resolve(new Response(null, { status: 404 })),
      ),
    );

    screenCoordsFor = () => ({
      x: (latestProps?.width ?? 320) / 2,
      y: (latestProps?.height ?? 400) / 2,
    });
    const palette = fallbackGraphPalette('light');
    const view = renderWithI18n(<GraphView activeDocName="notes.md" palette={palette} />);

    const mountFrame = Promise.withResolvers<void>();
    requestAnimationFrame(() => mountFrame.resolve());
    await mountFrame.promise;
    pendingGraph.resolve();

    await waitFor(() => expect(latestProps?.graphData.nodes).toHaveLength(2));
    expect(latestProps?.warmupTicks).toBe(150);
    expect(latestProps?.cooldownTicks).toBe(0);
    expect(centerAtSpy).not.toHaveBeenCalled();

    latestProps?.onEngineStop?.();
    expect(centerAtSpy).toHaveBeenCalledWith(40, 60, 0);
    expect(zoomSpy).toHaveBeenCalledWith(2.35, 0);

    centerAtSpy.mockClear();
    zoomSpy.mockClear();
    view.rerender(<GraphView activeDocName="elsewhere.md" palette={palette} />);
    await waitFor(() => expect(centerAtSpy).toHaveBeenCalledWith(120, 90, 0));
    expect(zoomSpy).toHaveBeenCalledWith(2.35, 0);

    const bornNow = Date.now();
    const freshNode = { ...latestProps?.graphData.nodes[0], x: 40, y: 60, bornAt: bornNow };
    const nodeCanvas = recordingCanvasContext();
    latestProps?.nodeCanvasObject?.(freshNode, nodeCanvas.ctx, 2);
    expect(nodeCanvas.alphas).toEqual([1]);

    const freshLinkColor = latestProps?.linkColor?.({
      ...latestProps?.graphData.links[0],
      bornAt: bornNow,
    });
    const settledLinkColor = latestProps?.linkColor?.({
      ...latestProps?.graphData.links[0],
      bornAt: bornNow - 10_000,
    });
    expect(freshLinkColor).toBe(settledLinkColor);

    screenCoordsFor = (x: number, y: number) => ({ x: x + 40, y: y + 40 });
    const labelCanvas = recordingCanvasContext();
    for (const node of latestProps?.graphData.nodes ?? []) {
      node.bornAt = bornNow;
    }
    latestProps?.onRenderFramePost?.(labelCanvas.ctx, 2);
    expect(labelCanvas.texts).toContain('Notes');
  });

  test('preserves physics settling, animated camera focus, and birth gating under normal motion', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setReducedMotion('no-preference');

    const palette = fallbackGraphPalette('light');
    const view = renderWithI18n(<GraphView activeDocName="notes.md" palette={palette} />);

    await waitFor(() => expect(latestProps?.graphData.nodes).toHaveLength(2));
    expect(latestProps?.warmupTicks).toBe(0);
    expect(latestProps?.cooldownTicks).toBe(150);

    centerAtSpy.mockClear();
    zoomSpy.mockClear();
    latestProps?.onEngineStop?.();
    expect(centerAtSpy).toHaveBeenCalledWith(40, 60, 350);
    expect(zoomSpy).toHaveBeenCalledWith(2.35, 350);

    centerAtSpy.mockClear();
    zoomSpy.mockClear();
    view.rerender(<GraphView activeDocName="elsewhere.md" palette={palette} />);
    await waitFor(() => expect(centerAtSpy).toHaveBeenCalledWith(120, 90, 350));
    expect(zoomSpy).toHaveBeenCalledWith(2.35, 350);

    const bornNow = Date.now();
    screenCoordsFor = (x: number, y: number) => ({ x: x + 40, y: y + 40 });
    const labelCanvas = recordingCanvasContext();
    for (const node of latestProps?.graphData.nodes ?? []) {
      node.bornAt = bornNow;
    }
    latestProps?.onRenderFramePost?.(labelCanvas.ctx, 2);
    expect(labelCanvas.texts).toEqual([]);
  });
});

expectPageListDoublesToConform('usePageList');
