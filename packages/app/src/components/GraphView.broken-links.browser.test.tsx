import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { GraphNode } from './graph-view-utils';

type DrawNode = (
  node: GraphNode & { x: number; y: number },
  ctx: CanvasRenderingContext2D,
  globalScale: number,
) => void;

const forceGraph: {
  drawNode?: DrawNode;
  nodes: GraphNode[];
} = { nodes: [] };
let listing: Partial<PageList> = {};

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('react-force-graph-2d', () => ({
  default: (props: { nodeCanvasObject: DrawNode; graphData: { nodes: GraphNode[] } }) => {
    forceGraph.drawNode = props.nodeCanvasObject;
    forceGraph.nodes = props.graphData.nodes;
    return null;
  },
}));
vi.mock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));
vi.mock('@/lib/link-graph-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/link-graph-client')>()),
  readLinkGraph: async () => ({
    nodes: [
      {
        kind: 'doc',
        linkKind: 'document',
        id: 'notes',
        label: 'Notes',
        documentPath: 'notes',
        anchor: null,
      },
      {
        kind: 'doc',
        linkKind: 'document',
        id: 'elsewhere',
        label: 'Elsewhere',
        documentPath: 'elsewhere',
        anchor: null,
      },
      {
        kind: 'doc',
        linkKind: 'missing_document',
        id: 'plan',
        label: 'plan',
        documentPath: 'plan',
        anchor: null,
      },
      {
        kind: 'doc',
        linkKind: 'document',
        id: '.ok/config',
        label: 'Config',
        documentPath: '.ok/config',
        path: '.ok/config.md',
        anchor: null,
      },
    ],
    links: [{ source: 'notes', target: 'elsewhere' }],
  }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(listing),
}));

const { GraphView } = await import('./GraphView');

async function drawsBrokenLink(documentPath: string): Promise<boolean> {
  renderWithI18n(<GraphView activePath="notes" palette={fallbackGraphPalette('light')} />);
  await waitFor(() => expect(forceGraph.nodes.some((node) => node.id === documentPath)).toBe(true));
  const node = forceGraph.nodes.find((candidate) => candidate.id === documentPath);
  if (!node || !forceGraph.drawNode) throw new Error(`the graph did not draw ${documentPath}`);
  const dashes: number[][] = [];
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) =>
      key in target
        ? target[key]
        : key === 'setLineDash'
          ? (dash: number[]) => dashes.push(dash)
          : () => undefined,
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  forceGraph.drawNode({ ...node, x: 0, y: 0 }, ctx, 1);
  return dashes.some((dash) => dash.length > 0);
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forceGraph.drawNode = undefined;
  forceGraph.nodes = [];
  listing = {};
});

test('a node the server marks as a missing document draws as a broken link, even when a page list matches its name elsewhere', async () => {
  listing = { pages: new Set(['notes', 'archive/plan']) };
  expect(await drawsBrokenLink('plan')).toBe(true);
});

test('a node the server marks as a document never draws as a broken link', async () => {
  listing = { pages: new Set(['notes']) };
  expect(await drawsBrokenLink('elsewhere')).toBe(false);
});

test.each([false, true])(
  'clicking a canvas document opens the path the graph gives it (listed: %s)',
  async (listed) => {
    const startingAddress = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', startingAddress));
    listing = { pages: new Set(['notes']), listed, error: null };
    window.location.hash = '#/notes.md';
    const destination = vi.fn();
    renderWithI18n(
      <GraphView
        activePath="notes"
        onDestinationRequested={destination}
        palette={fallbackGraphPalette('light')}
      />,
    );
    await waitFor(() => expect(window.__graphHarness?.clickDoc('.ok/config')).toBe(true));
    expect(destination).toHaveBeenCalledWith('.ok/config');
    expect(window.location.hash).toBe('#/.ok/config.md');
  },
);

expectPageListDoublesToConform('usePageList');
