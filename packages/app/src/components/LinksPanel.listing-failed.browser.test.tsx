import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { documentIndexOf } from '@/editor/document-index';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const LISTING_ERROR = 'The file list could not be loaded.';
const refetchListing = vi.fn(async () => 'failed' as const);
let listedPages = new Set(['draft']);

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: listedPages,
      documentIndex: documentIndexOf(new Set(), false),
      listed: false,
      error: LISTING_ERROR,
      refetch: refetchListing,
    }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');

beforeEach(() => {
  listedPages = new Set(['draft']);
  refetchListing.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('a known page with no listed path shows the failed listing and a retry instead of staying busy', async () => {
  const { container } = renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="draft" />
    </TooltipProvider>,
  );

  expect((await screen.findAllByText(LISTING_ERROR)).length).toBeGreaterThan(0);
  const sections = Array.from(container.querySelectorAll('[aria-busy]'));
  expect(sections).toHaveLength(3);
  expect(sections.map((section) => section.getAttribute('aria-busy'))).toEqual([
    'false',
    'false',
    'false',
  ]);

  fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
  expect(refetchListing).toHaveBeenCalledTimes(1);
});

test('a page opened without the listing shows the failed listing and a retry in every section', async () => {
  listedPages = new Set();
  const { container } = renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes/plan" />
    </TooltipProvider>,
  );

  expect(await screen.findAllByText(LISTING_ERROR)).toHaveLength(3);
  const sections = Array.from(container.querySelectorAll('[aria-busy]'));
  expect(sections.map((section) => section.getAttribute('aria-busy'))).toEqual([
    'false',
    'false',
    'false',
  ]);

  fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
  expect(refetchListing).toHaveBeenCalledTimes(1);
});

expectPageListDoublesToConform('usePageList');
