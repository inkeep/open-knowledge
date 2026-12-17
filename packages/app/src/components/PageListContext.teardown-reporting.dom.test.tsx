import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import {
  listingOf,
  listingRefused,
  listingUnreachable,
  listingUnreadable,
} from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';

vi.doMock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

vi.doMock('@/editor/page-list-cache', () => ({
  shownSoleDocument: () => null,
  onPageListRefreshRequested: () => () => {},
  subscribeDocumentIndex: () => () => {},
  beginPageListRefresh: () => 1,
  buildPageIconsIndex: () => new Map<string, string>(),
  buildPagesBySlugIndex: () => new Map<string, string>(),
  buildPagesByBasenameIndex: () => new Map<string, string>(),
  cancelScheduledPageListRefresh: () => {},
  endPageListRefresh: () => {},
  publishPageListRefreshOutcome: () => {},
  schedulePageListRefresh: () => {},
  setPageListCache: () => {},
}));

const LOAD_PAGES_FAILURE = '[PageListContext] Failed to load pages:';

interface Deferred {
  resolve: (listing: BrainListing) => void;
  reject: (cause: unknown) => void;
}

let listingRequests: Deferred[] = [];
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

const listBrainEntries = vi.fn(
  (_query: BrainListingQuery, _signal?: AbortSignal) =>
    new Promise<BrainListing>((resolve, reject) => {
      listingRequests.push({ resolve, reject });
    }),
);
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

function documentRows(documentPaths: readonly string[]) {
  return documentPaths.map((documentPath) => ({
    kind: 'document',
    documentPath,
    title: documentPath,
    size: 1,
    modified: '2026-01-01T00:00:00.000Z',
  }));
}

function listed(documentPaths: readonly string[], rows: readonly unknown[] = []): BrainListing {
  return listingOf([...documentRows(documentPaths), ...rows]);
}

function loadPagesFailures(): unknown[][] {
  return consoleErrorSpy.mock.calls.filter((call) => call[0] === LOAD_PAGES_FAILURE);
}

async function takeRound(): Promise<Deferred> {
  await waitFor(() => {
    expect(listingRequests.length).toBeGreaterThan(0);
  });
  const listing = listingRequests.shift();
  if (!listing) throw new Error('takeRound: no in-flight listing');
  return listing;
}

async function flush(run: () => void) {
  await act(async () => {
    run();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const SEEDED_ROWS = [
  { kind: 'asset', path: 'images/diagram.png' },
  { kind: 'folder', path: 'archive' },
  { kind: 'file', path: 'notes/todo.txt' },
];

async function seedKnownPaths() {
  const first = await takeRound();
  await flush(() => {
    first.resolve(listed(['Alpha'], SEEDED_ROWS));
  });
  await waitFor(() => {
    expect(screen.getByTestId('assets').textContent).toBe('images/diagram.png');
  });
  expectKnownPathsIntact();
}

function expectKnownPathsIntact() {
  expect(screen.getByTestId('assets').textContent).toBe('images/diagram.png');
  expect(screen.getByTestId('folders').textContent).toBe('archive');
  expect(screen.getByTestId('files').textContent).toBe('notes/todo.txt');
}

async function issueNextRound() {
  await flush(() => {
    window.dispatchEvent(new Event('focus'));
  });
  return takeRound();
}

beforeEach(() => {
  listingRequests = [];
  listBrainEntries.mockClear();
  __resetDocumentListInflightForTests();
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
  __resetDocumentListInflightForTests();
});

const { PageListProvider, usePageList } = await import('./PageListContext');

function Probe() {
  const { loading, error, pages, assetPaths, folderPaths, filePaths } = usePageList();
  return (
    <div>
      <span data-testid="phase">{loading ? 'loading' : 'ready'}</span>
      <span data-testid="error">{error ?? ''}</span>
      <span data-testid="pages">{[...pages].sort().join(',')}</span>
      <span data-testid="assets">{[...assetPaths].sort().join(',')}</span>
      <span data-testid="folders">{[...folderPaths].sort().join(',')}</span>
      <span data-testid="files">{[...filePaths].sort().join(',')}</span>
    </div>
  );
}

function renderProvider() {
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
}

describe('PageListProvider teardown reporting', () => {
  test('a listing failure on a live document reaches the error log and the error state', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      round.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Failed to load pages');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('a listing failure that follows a non-bfcache pagehide reaches neither', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      round.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });

  test('a refresh issued after the pagehide latched is still reported when it fails', async () => {
    renderProvider();
    const first = await takeRound();
    await flush(() => {
      first.resolve(listed(['Alpha']));
    });
    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      window.dispatchEvent(new Event('focus'));
    });

    const second = await takeRound();
    await flush(() => {
      second.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Failed to load pages');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('a trailing refresh the scheduler queued while the document was live is not reported when teardown kills it', async () => {
    renderProvider();
    const first = await takeRound();

    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      first.reject(listingUnreachable());
    });

    const trailing = await takeRound();
    await flush(() => {
      trailing.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });

  test('a trailing refresh the scheduler queued after the pagehide latched is still reported when it fails', async () => {
    renderProvider();
    const first = await takeRound();

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      window.dispatchEvent(new Event('focus'));
    });

    await flush(() => {
      first.reject(listingUnreachable());
    });

    const trailing = await takeRound();
    await flush(() => {
      trailing.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Failed to load pages');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('a trailing refresh queued while live is reported when the document comes back before it fails', async () => {
    renderProvider();
    const first = await takeRound();

    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      first.resolve(listed(['Alpha']));
    });

    const trailing = await takeRound();
    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      trailing.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Failed to load pages');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('a refresh issued while live after an earlier latched ask was consumed is not reported when teardown kills it', async () => {
    renderProvider();
    const first = await takeRound();
    await flush(() => {
      first.resolve(listed(['Alpha']));
    });
    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      window.dispatchEvent(new Event('focus'));
    });

    const latched = await takeRound();
    await flush(() => {
      latched.resolve(listed(['Alpha', 'Beta']));
    });
    await waitFor(() => {
      expect(screen.getByTestId('pages').textContent).toBe('Alpha,Beta');
    });

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      window.dispatchEvent(new Event('focus'));
    });

    const revived = await takeRound();
    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      revived.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });

  test('a throw raised while applying a fetched listing during teardown is still reported', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      round.resolve(listingOf([null]));
    });

    await waitFor(() => {
      expect(loadPagesFailures()).toHaveLength(1);
    });
  });

  test('a failed refresh on a live document reports the error and keeps the last known paths', async () => {
    renderProvider();
    await seedKnownPaths();

    const second = await issueNextRound();
    await flush(() => {
      second.reject(listingUnreachable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Failed to load pages');
    });
    expect(loadPagesFailures()).toHaveLength(1);
    expectKnownPathsIntact();
  });

  test('a failed refresh during teardown preserves the known paths and the provider reports nothing', async () => {
    renderProvider();
    await seedKnownPaths();

    const second = await issueNextRound();
    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      second.reject(listingUnreadable());
    });

    await act(async () => {});
    expectKnownPathsIntact();
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });

  test('a refused listing on a live document reaches the error log and the error state', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      round.reject(listingRefused('page list unavailable', 500));
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('page list unavailable');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('a refused listing that follows a non-bfcache pagehide reaches neither', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      round.reject(listingRefused('page list unavailable', 500));
    });

    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });

  test('an unreadable listing on a live document reaches the error log and the error state', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      round.reject(listingUnreadable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('Response did not match the contract');
    });
    expect(loadPagesFailures()).toHaveLength(1);
  });

  test('an unreadable listing that follows a non-bfcache pagehide reaches neither', async () => {
    renderProvider();
    const round = await takeRound();

    await flush(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      round.reject(listingUnreadable());
    });

    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(loadPagesFailures()).toEqual([]);
  });
});
