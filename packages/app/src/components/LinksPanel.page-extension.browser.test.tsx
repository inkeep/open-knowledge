import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(['draft']),
      pageExtensions: new Map([['draft', '.mdx']]),
    }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');

const requestedPaths: { route: string; path: string | null }[] = [];

beforeEach(() => {
  requestedPaths.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const route = brainApiRoute(input);
      if (route === 'links/forward' || route === 'links/backlinks')
        requestedPaths.push({ route, path: brainApiQuery(input).get('path') });
      switch (route) {
        case 'links/forward':
          return Response.json({ items: [], assets: [] });
        case 'links/backlinks':
          return Response.json({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 });
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('a page the listing has not confirmed yet is read by its .mdx path', async () => {
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel docName="draft" />
    </TooltipProvider>,
  );

  await waitFor(() =>
    expect(new Set(requestedPaths.map(({ route }) => route))).toEqual(
      new Set(['links/backlinks', 'links/forward']),
    ),
  );
  expect(new Set(requestedPaths.map(({ path }) => path))).toEqual(new Set(['draft.mdx']));
});

expectPageListDoublesToConform('usePageList');
