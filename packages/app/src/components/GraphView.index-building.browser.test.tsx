import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('react-force-graph-2d', () => ({ default: () => null }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes', 'elsewhere']) }),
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

function indexBuilding(retryAfterSeconds: number): Response {
  return Response.json(
    {
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Link index is building',
      data: { reason: 'index_building', retryAfterSeconds },
    },
    { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
  );
}

let graphAnswers: (() => Response)[];
let graphRequests = 0;
let stats: [number, number, boolean][];

function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function mount(): void {
  renderWithI18n(
    <GraphView
      activeDocName="notes"
      palette={fallbackGraphPalette('light')}
      onStatsChange={(nodes, links, loading) => stats.push([nodes, links, loading])}
    />,
  );
}

beforeEach(() => {
  graphRequests = 0;
  stats = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) !== 'links/graph') return new Response(null, { status: 404 });
      graphRequests += 1;
      return graphAnswers[Math.min(graphRequests, graphAnswers.length) - 1]();
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the graph while the link index is building', () => {
  test('shows Preparing graph as a status instead of the server message', async () => {
    graphAnswers = [() => indexBuilding(45)];
    mount();

    const status = await screen.findByText('Preparing graph');
    expect(status.getAttribute('role')).toBe('status');
    expect(screen.queryByText('Link index is building')).toBeNull();
    await settled();
    expect(stats).toEqual([[0, 0, true]]);
    expect(graphRequests).toBe(1);
  });

  test('asks again after Retry-After and draws the graph once the index answers', async () => {
    graphAnswers = [() => indexBuilding(1), () => Response.json(GRAPH_BODY)];
    mount();

    await screen.findByText('Preparing graph');
    await waitFor(() => expect(stats.at(-1)).toEqual([2, 1, false]), { timeout: 5_000 });
    expect(screen.queryByText('Preparing graph')).toBeNull();
    expect(
      screen.getByRole('listbox', { name: 'Graph visualization of document links' }),
    ).toBeTruthy();
    expect(graphRequests).toBe(2);
  });
});

expectPageListDoublesToConform('usePageList');
