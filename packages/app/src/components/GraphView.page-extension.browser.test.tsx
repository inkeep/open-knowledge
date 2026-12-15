import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const listingLoading = pageListDouble({ loading: true });
const listedAsMdx = pageListDouble({
  pages: new Set(['notes.mdx']),
  pageExtensions: new Map([['notes.mdx', '.mdx']]),
});
let pageList: PageList = listedAsMdx;

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageList }));
vi.mock('react-force-graph-2d', () => ({ default: () => null }));

expectPageListDoublesToConform('usePageList');

const { GraphView } = await import('./GraphView');

const focusedPaths: (string | null)[] = [];

beforeEach(() => {
  focusedPaths.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) !== 'links/graph') return new Response(null, { status: 404 });
      focusedPaths.push(brainApiQuery(input).get('path'));
      return Response.json({ nodes: [], links: [], truncated: false });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  pageList = listedAsMdx;
});

function graphOf(activeDocName: string) {
  return <GraphView activeDocName={activeDocName} palette={fallbackGraphPalette('light')} />;
}

test('the focused graph of an .mdx page is read by its .mdx path', async () => {
  renderWithI18n(graphOf('notes.mdx'));

  await waitFor(() => expect(focusedPaths).toHaveLength(1));
  expect(focusedPaths).toEqual(['notes.mdx']);
});

test('while the listing loads, the focused graph waits for the listed page instead of guessing its path', async () => {
  pageList = listingLoading;
  const view = renderWithI18n(graphOf('notes.mdx'));

  pageList = listedAsMdx;
  view.rerender(graphOf('notes.mdx'));

  await waitFor(() => expect(focusedPaths).toContain('notes.mdx'));
  expect(focusedPaths).toEqual(['notes.mdx']);
});

test('while the listing loads, the graph says it is loading and marks its empty listbox busy', async () => {
  pageList = listingLoading;
  renderWithI18n(graphOf('notes.mdx'));

  expect(await screen.findByRole('status')).toHaveTextContent('Loading graph');
  const listbox = screen.getByRole('listbox', { name: 'Graph visualization of document links' });
  expect(listbox).toHaveAttribute('aria-busy', 'true');
  expect(focusedPaths).toEqual([]);
});
