import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { queryClient } from '@/lib/data/query-client';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsPath,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('react-force-graph-2d', () => ({ default: () => null }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: null, systemProvider: null }),
  useOptionalDocumentContext: () => ({
    activeProvider: null,
    activePath: null,
    systemProvider: null,
  }),
}));
vi.mock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));

const { OutlinePanel } = await import('./OutlinePanel');
const { LinksPanel } = await import('./LinksPanel');
const { GraphView } = await import('./GraphView');
const { TimelineContent } = await import('./TimelinePanel');
const OFFLINE = 'Not available offline. This will load when you reconnect.';
const AFTER_ONE_RETRY = { timeout: 4_000 };
let failure: Error | null;
const clients: QueryClient[] = [];

function renderPanel(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
  publishListedDocuments(['notes.md']);
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (failure) throw failure;
      const route = brainApiRoute(input);
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return metadata;
      const headingsOf = headingsPath(input);
      if (headingsOf !== null) return documentHeadingsAnswer(headingsOf, []);
      if (listsDocumentVersions(input)) return Response.json({ items: [], nextCursor: null });
      const body =
        route === 'links/backlinks'
          ? { items: [], unindexedDocuments: [], unindexedDocumentCount: 0 }
          : route === 'links/forward'
            ? { items: [], assets: [] }
            : route === 'links/graph'
              ? { nodes: [], links: [], truncated: false }
              : { entries: [] };
      return Response.json(body);
    }),
  );
});
afterEach(() => {
  setBrowserBrainId(null);
  cleanup();
  clients.splice(0).forEach((client) => {
    client.clear();
  });
  queryClient.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const surfaces = [
  {
    name: 'outline',
    ui: () => <OutlinePanel documentPath="notes.md" isSourceMode={false} />,
    empty: 'No headings yet.',
  },
  {
    name: 'links, outgoing and assets',
    ui: () => <LinksPanel documentPath="notes.md" />,
    empty: 'No pages link here yet.',
  },
  {
    name: 'graph',
    ui: () => <GraphView activePath="notes.md" palette={fallbackGraphPalette('light')} />,
    empty: 'No links yet. Add wiki links or markdown links to build a graph.',
  },
  {
    name: 'history',
    ui: () => <TimelineContent documentPath="notes.md" onScreen />,
    empty: 'No history yet',
  },
];

describe.each(surfaces)('$name offline loading', ({ ui, empty, name }) => {
  function mount() {
    renderPanel(ui());
  }
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    mount();
    expect((await screen.findAllByText(OFFLINE, {}, AFTER_ONE_RETRY)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    failure = null;
    act(() => notifyConnectionRecovered());
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
    if (name === 'history') expect(screen.getByText(/No.*history|No.*versions/)).toBeTruthy();
    else expect(screen.getByText(empty)).toBeTruthy();
  });
  test.each([new Error('Permission denied'), new TypeError('Cannot read properties of undefined')])(
    'non-network failures retain the existing error: %s',
    async (error) => {
      window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
      failure = error;
      mount();
      expect(
        (
          await screen.findAllByText(
            name === 'history'
              ? 'History unavailable'
              : name === 'outline'
                ? 'Failed to load headings'
                : error.message,
            {},
            AFTER_ONE_RETRY,
          )
        ).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByText(OFFLINE)).toBeNull();
    },
  );
  test('local network failures retain the existing error', async () => {
    mount();
    expect(
      (
        await screen.findAllByText(
          name === 'history'
            ? 'History unavailable'
            : name === 'outline'
              ? 'Failed to load headings'
              : 'Failed to fetch',
          {},
          AFTER_ONE_RETRY,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(OFFLINE)).toBeNull();
    const attempts = vi.mocked(fetch).mock.calls.length;
    act(() => notifyConnectionRecovered());
    expect(vi.mocked(fetch).mock.calls.length).toBe(attempts);
  });
});

expectPageListDoublesToConform('usePageList');
