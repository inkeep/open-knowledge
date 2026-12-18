import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingRefused, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { ResourceError } from '@/lib/data/resource-error';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, usePageList } from './PageListContext';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();

async function settle() {
  await act(async () => {});
}

function Probe() {
  const { pages, error } = usePageList();
  return <span data-testid="pages">{error ?? [...pages].join(',')}</span>;
}

const originalLocation = location.href;
let online = false;
let refusal: Error | null = null;
let listingCount = 0;
let failureMessage = 'offline';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  online = false;
  failureMessage = 'offline';
  refusal = null;
  listingCount = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  listBrainEntries.mockImplementation(async () => {
    listingCount++;
    if (!online) throw listingUnreachable(failureMessage);
    if (refusal !== null) throw refusal;
    return listingOf([{ kind: 'document', documentPath: 'recovered', title: 'Recovered' }]);
  });
});
afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  window.history.replaceState(null, '', originalLocation);
  __resetDocumentListInflightForTests();
  vi.useRealTimers();
  listBrainEntries.mockReset();
  vi.restoreAllMocks();
});

test.each(['online', 'openknowledge:connection-recovered', 'backoff'])(
  'page listing recovers using %s',
  async (signal) => {
    await act(async () =>
      render(
        <PageListProvider>
          <Probe />
        </PageListProvider>,
      ),
    );
    await settle();
    expect(screen.getByTestId('pages').textContent).toBe('Failed to load pages');
    online = true;
    await act(async () => {
      if (signal === 'backoff') vi.advanceTimersByTime(2_000);
      else window.dispatchEvent(new Event(signal));
    });
    await settle();
    expect(screen.getByTestId('pages').textContent).toBe('recovered');
  },
);

test('HTTP permission failures are terminal for automatic retries', async () => {
  online = true;
  refusal = listingRefused('Not a member of this project', 403);
  await act(async () =>
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    ),
  );
  await settle();
  const calls = listingCount;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(60_000);
  });
  await settle();
  expect(listingCount).toBe(calls);
  expect(screen.getByTestId('pages').textContent).toContain('Not a member of this project');
});

test('unmount stops page retries', async () => {
  const view = render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await settle();
  view.unmount();
  const calls = listingCount;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(60_000);
  });
  expect(listingCount).toBe(calls);
});

test('cloud sidebar shows plain offline copy and reloads on reconnect', async () => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  failureMessage = 'Failed to fetch';
  await act(async () =>
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    ),
  );
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe(
    'Not available offline. This will load when you reconnect.',
  );
  expect(screen.queryByText('Failed to fetch')).toBeNull();
  online = true;
  await act(async () => window.dispatchEvent(new Event('openknowledge:connection-recovered')));
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe('recovered');
});

test.each([
  ['a gateway timeout', () => listingRefused('Gateway Timeout', 504), 'Failed to load pages'],
  [
    'a window still waiting for its API client',
    () =>
      new ResourceError(
        'No project API client is available in this window',
        { status: null, source: 'transport' },
        { cause: new BrainApiUnavailableError('no-client') },
      ),
    'Failed to load pages',
  ],
])('%s retries the page listing', async (_name, failure, shown) => {
  online = true;
  refusal = failure();
  await act(async () =>
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    ),
  );
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe(shown);
  refusal = null;
  await act(async () => window.dispatchEvent(new Event('online')));
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe('recovered');
});

test('a project server that does not serve the project API keeps its message and is not retried', async () => {
  online = true;
  refusal = new ResourceError(
    "This project's server does not serve the project API",
    { status: null, source: 'client' },
    { cause: new BrainApiUnavailableError('server-outdated') },
  );
  await act(async () =>
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    ),
  );
  await settle();
  const calls = listingCount;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(60_000);
  });
  await settle();
  expect(listingCount).toBe(calls);
  expect(screen.getByTestId('pages').textContent).toBe(
    "This project's server does not serve the project API",
  );
});

test('refetch reports whether the listing it issued loaded, failed or was overtaken by a newer one', async () => {
  let pageList: ReturnType<typeof usePageList> | null = null;
  function Capture() {
    pageList = usePageList();
    return null;
  }
  await act(async () =>
    render(
      <PageListProvider>
        <Capture />
      </PageListProvider>,
    ),
  );
  await settle();
  const refetch = () => {
    if (pageList === null) throw new Error('PageListProvider did not render');
    return pageList.refetch();
  };

  let outcome: Awaited<ReturnType<typeof refetch>> | undefined;
  await act(async () => {
    outcome = await refetch();
  });
  expect(outcome).toBe('failed');

  online = true;
  await act(async () => {
    outcome = await refetch();
  });
  expect(outcome).toBe('loaded');

  let releaseOvertaken: (listing: BrainListing) => void = () => {};
  listBrainEntries.mockImplementationOnce(() => {
    const { promise, resolve } = Promise.withResolvers<BrainListing>();
    releaseOvertaken = resolve;
    return promise;
  });
  const overtaken = refetch();
  await settle();
  let newest: Awaited<ReturnType<typeof refetch>> | undefined;
  await act(async () => {
    newest = await refetch();
  });
  expect(newest).toBe('loaded');
  releaseOvertaken(listingOf([{ kind: 'document', documentPath: 'stale', title: 'Stale' }]));
  await act(async () => {
    outcome = await overtaken;
  });
  expect(outcome).toBe('superseded');
});
