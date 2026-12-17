import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock(import('@/lib/document-versions-client'), { spy: true });

import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { listOlderDocumentVersions } from '@/lib/document-versions-client';
import { closeTimelineDiff } from '@/lib/timeline-diff-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  documentVersionsRequest,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');

function historyOf(prefix: string, count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, index) =>
    editEntry(`${prefix}${index.toString(16).padStart(39, '0')}`, `${prefix} ${index}`),
  );
}

let originalFetch: typeof globalThis.fetch;
let histories: Map<string, TimelineEntry[]>;
let olderPageAnswer: (query: URLSearchParams) => Response | null;
let heldOlderPages: Map<string, PromiseWithResolvers<void>>;
let emptyLastPage: Set<string>;
const originalLocation = `${location.pathname}${location.search}${location.hash}`;

function historyPage(documentPath: string, query: URLSearchParams): Response {
  const history = histories.get(documentPath) ?? [];
  const cursor = query.get('cursor');
  const limit = Number(query.get('limit'));
  const start =
    cursor === null ? 0 : history.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = history.slice(start, start + limit);
  const last = items.at(-1);
  const more = emptyLastPage.has(documentPath)
    ? start + limit <= history.length
    : start + limit < history.length;
  return Response.json({
    items,
    nextCursor: more && last !== undefined ? `before-${last.version}` : null,
  });
}

function holdOlderPagesOf(documentPath: string): () => void {
  const held = Promise.withResolvers<void>();
  heldOlderPages.set(documentPath, held);
  return () => {
    heldOlderPages.delete(documentPath);
    held.resolve();
  };
}

async function settleOlderPageOf(documentPath: string, release: () => void): Promise<void> {
  const { calls, results } = vi.mocked(listOlderDocumentVersions).mock;
  const index = calls.findLastIndex(([requested]) => requested === documentPath);
  const answered = results[index]?.value;
  expect(answered).toBeInstanceOf(Promise);
  await act(async () => {
    release();
    await Promise.resolve(answered).catch(() => {});
  });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  olderPageAnswer = () => null;
  histories = new Map([['notes.md', historyOf('a', 250)]]);
  heldOlderPages = new Map();
  emptyLastPage = new Set();
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    const request = documentVersionsRequest(input);
    if (request?.kind !== 'list') return new Response(null, { status: 404 });
    const { documentPath, query } = request;
    if (query.get('cursor') === null) return historyPage(documentPath, query);
    await heldOlderPages.get(documentPath)?.promise;
    return olderPageAnswer(query) ?? historyPage(documentPath, query);
  }) as never;
  publishListedDocuments(['notes.md', 'other.md']);
});

afterEach(() => {
  for (const held of heldOlderPages.values()) held.resolve();
  globalThis.fetch = originalFetch;
  closeTimelineDiff();
  cleanup();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
  queryClient.clear();
});

function timeline(documentPath: string) {
  return (
    <TooltipProvider>
      <TimelineContent documentPath={documentPath} onScreen />
    </TooltipProvider>
  );
}

function rowOf(version: string | undefined): HTMLElement | undefined {
  return screen
    .getAllByTestId('timeline-entry-open')
    .find((row) => row.dataset.timelineEntryVersion === version);
}

function renderingFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining === 0) resolve();
      else requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function showOlder(): HTMLElement {
  return screen.getByRole('button', { name: 'Show older' });
}

test('Show older follows each continuation to the oldest version, keeping focus on the trigger until the last page', async () => {
  const history = histories.get('notes.md') ?? [];
  const { container: pane } = renderWithI18n(timeline('notes.md'));
  Object.assign(pane.style, { position: 'relative', height: '50vh', overflow: 'hidden' });
  await screen.findByText('a 99');
  expect(screen.queryByText('a 100')).toBeNull();

  await userEvent.click(showOlder());
  await screen.findByText('a 199');
  expect(screen.queryByText('a 200')).toBeNull();
  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
      '100 older versions loaded',
    ),
  );
  await renderingFrames(3);
  expect(document.activeElement).toBe(showOlder());

  await userEvent.click(showOlder());
  await screen.findByText('a 249');
  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(250);
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(rowOf(history[200]?.version)));
  const announcement = screen.getByTestId('timeline-show-older-status');
  expect(screen.getAllByRole('status')).toContain(announcement);
  expect(announcement.textContent).toBe('50 older versions loaded No earlier versions.');
  expect(pane.scrollHeight, 'older versions scroll inside the Timeline list').toBe(
    pane.clientHeight,
  );
});

test('a last page that adds no versions moves focus to the last version listed', async () => {
  histories.set('notes.md', historyOf('a', 200));
  emptyLastPage.add('notes.md');
  const history = histories.get('notes.md') ?? [];
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());
  await screen.findByText('a 199');

  await userEvent.click(showOlder());

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(rowOf(history[199]?.version)));
});

test('a last page that arrives after the reader moved focus elsewhere leaves focus where it is', async () => {
  histories.set('notes.md', historyOf('a', 150));
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(
    <>
      <input aria-label="Editor stand-in" />
      {timeline('notes.md')}
    </>,
  );
  await screen.findByText('a 99');
  await userEvent.click(showOlder());
  const elsewhere = screen.getByRole('textbox', { name: 'Editor stand-in' });
  await userEvent.click(elsewhere);

  await settleOlderPageOf('notes.md', release);

  expect(screen.getByText('a 149')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  expect(document.activeElement).toBe(elsewhere);
});

test('a page the first page no longer reaches does not take focus when its versions show up later', async () => {
  const history = histories.get('notes.md') ?? [];
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(
    <>
      <input aria-label="Editor stand-in" />
      {timeline('notes.md')}
    </>,
  );
  await screen.findByText('a 99');
  await userEvent.click(showOlder());
  histories.set('notes.md', historyOf('z', 250));
  await act(() => queryClient.refetchQueries());
  await screen.findByText('z 99');

  await settleOlderPageOf('notes.md', release);
  expect(screen.queryByText('a 100')).toBeNull();
  expect(document.activeElement).toBe(showOlder());
  const elsewhere = screen.getByRole('textbox', { name: 'Editor stand-in' });
  await userEvent.click(elsewhere);

  histories.set('notes.md', history.slice(1));
  await act(() => queryClient.refetchQueries());
  await screen.findByText('a 100');

  expect(document.activeElement).toBe(elsewhere);
});

test('a refreshed first page replaces an editing period it extended instead of listing it twice', async () => {
  const history = histories.get('notes.md') ?? [];
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());
  await screen.findByText('a 199');
  const superseded = history[0]?.version;
  histories.set('notes.md', [editEntry(`b${'0'.repeat(39)}`, 'a 0 extended'), ...history.slice(1)]);

  await queryClient.refetchQueries();

  await screen.findByText('a 0 extended');
  expect(rowOf(superseded)).toBeUndefined();
  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(200);
  expect(screen.getByText('a 199')).toBeTruthy();
});

test('an older page for a document the reader left does not replace the older versions of the one on screen', async () => {
  histories.set('other.md', historyOf('c', 150));
  const releaseNotes = holdOlderPagesOf('notes.md');
  const { rerender } = renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());

  rerender(timeline('other.md'));
  await screen.findByText('c 99');
  await userEvent.click(showOlder());
  await screen.findByText('c 149');

  await settleOlderPageOf('notes.md', releaseNotes);

  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(150);
  expect(screen.getByText('c 149')).toBeTruthy();
  expect(screen.queryByText('a 100')).toBeNull();
});

test('a request still loading when the panel is hidden and shown again still lands', async () => {
  const release = holdOlderPagesOf('notes.md');
  const inActivity = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>{timeline('notes.md')}</Activity>
  );
  const { rerender } = renderWithI18n(inActivity('visible'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());

  rerender(inActivity('hidden'));
  rerender(inActivity('visible'));
  await settleOlderPageOf('notes.md', release);

  expect(await screen.findByText('a 199')).toBeTruthy();
  expect(showOlder().getAttribute('aria-disabled')).toBeNull();
});

test('an older page that fails to load says so, keeps the versions already listed, and can be asked for again', async () => {
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());
  await screen.findByText('a 199');
  const status = () => screen.getByTestId('timeline-show-older-status');
  const release = holdOlderPagesOf('notes.md');
  olderPageAnswer = () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');

  await userEvent.click(showOlder());
  await waitFor(() =>
    expect(screen.getAllByRole('status').some((region) => region.textContent === 'Loading')).toBe(
      true,
    ),
  );
  await settleOlderPageOf('notes.md', release);

  expect(status().textContent).toBe('Temporarily unavailable, try again.');
  expect(status().getAttribute('role')).toBe('status');
  expect(screen.getByText('a 199')).toBeTruthy();
  expect(screen.queryByText('a 200')).toBeNull();

  olderPageAnswer = () => null;
  await userEvent.click(showOlder());

  expect(await screen.findByText('a 249')).toBeTruthy();
});

test.each([
  [403, 'FORBIDDEN', 'Project access denied'],
  [401, 'UNAUTHORIZED', 'Sign in again'],
])(
  'an older page the reader is no longer allowed to read says access was refused (%i)',
  async (status, code, message) => {
    olderPageAnswer = () => publicApiError(status, code, message);
    renderWithI18n(timeline('notes.md'));
    await screen.findByText('a 99');

    await userEvent.click(showOlder());

    await waitFor(() =>
      expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
        'Access was refused. Check your sign-in and brain permissions.',
      ),
    );
  },
);

test('a first-page poll that moves the continuation keeps a loading older page disabled and announced', async () => {
  const history = histories.get('notes.md') ?? [];
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());

  histories.set('notes.md', [editEntry('f'.repeat(40), 'newest edit'), ...history]);
  await act(() => queryClient.refetchQueries());
  await screen.findByText('newest edit');

  expect(showOlder().getAttribute('aria-disabled')).toBe('true');
  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe('Loading'),
  );

  await settleOlderPageOf('notes.md', release);

  await screen.findByText('a 199');
  expect(showOlder().getAttribute('aria-disabled')).toBeNull();
});

test('a failure that lands after the first page moved still says so, and stays said', async () => {
  const history = histories.get('notes.md') ?? [];
  const release = holdOlderPagesOf('notes.md');
  olderPageAnswer = () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  await userEvent.click(showOlder());

  histories.set('notes.md', [editEntry('f'.repeat(40), 'newest edit'), ...history]);
  await act(() => queryClient.refetchQueries());
  await screen.findByText('newest edit');

  await settleOlderPageOf('notes.md', release);
  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
      'Temporarily unavailable, try again.',
    ),
  );

  histories.set('notes.md', [editEntry('9'.repeat(40), 'newer edit'), ...history]);
  await act(() => queryClient.refetchQueries());
  await screen.findByText('newer edit');

  expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
    'Temporarily unavailable, try again.',
  );
});

test('an older page this build cannot read asks for a reload instead of a retry', async () => {
  olderPageAnswer = () =>
    Response.json({ items: [editEntry('e'.repeat(40), 'unreadable')], nextCursor: 42 });
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');

  await userEvent.click(showOlder());

  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
      "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
    ),
  );
});

test('an answer from something other than the server names the gateway instead of a retry', async () => {
  olderPageAnswer = () =>
    new Response('<!doctype html><html><body>A sign-in page</body></html>', {
      headers: { 'content-type': 'text/html' },
    });
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');

  await userEvent.click(showOlder());

  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
      'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
    ),
  );
});

test('an older page whose document is gone ends the list without a failure or a log', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  olderPageAnswer = () =>
    publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');
  histories.set('notes.md', []);

  await userEvent.click(showOlder());

  await screen.findByText('No history yet');
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  expect(screen.queryByTestId('timeline-show-older-status')).toBeNull();
  expect(screen.queryByText('Temporarily unavailable, try again.')).toBeNull();
  expect(logged).not.toHaveBeenCalledWith(
    expect.stringContaining('ok-timeline-history-request-failed'),
  );
  logged.mockRestore();
});

test('an older page that cannot reach the cloud says it will load on reconnect, and does', async () => {
  window.history.replaceState(null, '', '/projects/p1/');
  olderPageAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 99');

  await userEvent.click(showOlder());

  await waitFor(() =>
    expect(screen.getByTestId('timeline-show-older-status').textContent).toBe(
      'Not available offline. This will load when you reconnect.',
    ),
  );

  olderPageAnswer = () => null;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
  });

  await waitFor(() => expect(screen.getByText('a 199')).toBeTruthy(), { timeout: 5_000 });
});
