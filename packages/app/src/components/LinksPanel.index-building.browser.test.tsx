import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes', 'elsewhere']) }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');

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

function backlinksFound(): Response {
  return Response.json({
    items: [
      {
        id: '00000000-0000-4000-8000-0000000000e1',
        path: 'elsewhere.md',
        title: 'Elsewhere',
        anchor: null,
      },
    ],
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
  });
}

let backlinksAnswers: (() => Response)[];
let backlinksRequests = 0;

function mount(): void {
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel docName="notes" />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  backlinksRequests = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      switch (brainApiRoute(input)) {
        case 'links/forward':
          return Response.json({ items: [], assets: [] });
        case 'links/backlinks':
          backlinksRequests += 1;
          return backlinksAnswers[Math.min(backlinksRequests, backlinksAnswers.length) - 1]();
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

describe('the Links panel while the link index is building', () => {
  test('shows Preparing links as a status instead of the server message', async () => {
    backlinksAnswers = [() => indexBuilding(45)];
    mount();

    const status = await screen.findByText('Preparing links');
    expect(status.getAttribute('role')).toBe('status');
    expect(screen.queryByText('Link index is building')).toBeNull();
    expect(await screen.findByText("This page doesn't link to anything yet.")).toBeTruthy();
    expect(backlinksRequests).toBe(1);
  });

  test('asks again after Retry-After and lists the backlinks once the index answers', async () => {
    backlinksAnswers = [() => indexBuilding(1), () => indexBuilding(1), backlinksFound];
    mount();

    await screen.findByText('Preparing links', {}, { timeout: 5_000 });
    expect(await screen.findByText('Elsewhere', {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByText('Preparing links')).toBeNull();
    expect(backlinksRequests).toBe(3);
  });
});

expectPageListDoublesToConform('usePageList');
