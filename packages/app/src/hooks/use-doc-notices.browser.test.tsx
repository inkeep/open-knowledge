import type { DocNoticeWire } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  DOC_NOTICES_PAGE_RETRY_MS,
  DOC_NOTICES_PAGE_TRIES,
  DocNoticesProvider,
  useDocNotices,
} from './use-doc-notices';

function notice(id: string, documentPath: string): DocNoticeWire {
  return {
    id,
    path: documentPath,
    file: `${documentPath}.md`,
    kind: 'both_kept',
    kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
    createdAt: '2026-10-20T12:00:00.000Z',
    lastAt: '2026-10-20T12:00:00.000Z',
    events: 1,
  };
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/local-api');
});

let serverNotices: DocNoticeWire[] = [];
let pageSize = Number.POSITIVE_INFINITY;
let listCalls = 0;
let failingCursors = new Map<string, number>();
let pageFailure = { status: 503, code: 'SERVICE_UNAVAILABLE' };
let dismissal: { readonly release: Promise<void>; readonly status: number } | null = null;
let dismissedRequests: unknown[] = [];
let heldCursor: { readonly cursor: string; readonly release: Promise<void> } | null = null;
let requests: { readonly cursor: string | null; readonly signal: AbortSignal | undefined }[] = [];

beforeEach(() => {
  serverNotices = [];
  pageSize = Number.POSITIVE_INFINITY;
  listCalls = 0;
  failingCursors = new Map();
  pageFailure = { status: 503, code: 'SERVICE_UNAVAILABLE' };
  dismissal = null;
  dismissedRequests = [];
  heldCursor = null;
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (url.pathname === '/v1/local/doc-notices/dismiss' && dismissal !== null) {
        const { release, status } = dismissal;
        dismissedRequests.push(
          await new Request(input instanceof Request ? input : url, init).json(),
        );
        await release;
        return status === 200
          ? Response.json({ dismissed: true })
          : Response.json({ code: 'INTERNAL_SERVER_ERROR', message: 'failed' }, { status: 500 });
      }
      if (url.pathname !== '/v1/local/doc-notices') return new Response(null, { status: 404 });
      listCalls++;
      const cursor = url.searchParams.get('cursor');
      requests.push({
        cursor,
        signal: input instanceof Request ? input.signal : (init?.signal ?? undefined),
      });
      if (cursor !== null && heldCursor?.cursor === cursor) await heldCursor.release;
      const failures = cursor === null ? 0 : (failingCursors.get(cursor) ?? 0);
      if (cursor !== null && failures > 0) {
        failingCursors.set(cursor, failures - 1);
        return Response.json(
          { code: pageFailure.code, message: 'failed' },
          { status: pageFailure.status },
        );
      }
      const start = Number(cursor ?? '0');
      const end = start + pageSize;
      return Response.json({
        items: serverNotices.slice(start, end),
        nextCursor: end < serverNotices.length ? String(end) : null,
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Probe({ documentPath }: { documentPath: string }) {
  const { notices, dismiss } = useDocNotices(documentPath);
  const ids = notices.map((shown) => shown.id).join(',');
  return (
    <>
      <span data-testid={`notice-${documentPath}`}>{ids === '' ? 'none' : ids}</span>
      {notices.map((shown) => (
        <button key={shown.id} type="button" onClick={() => dismiss(shown)}>
          dismiss {shown.id}
        </button>
      ))}
    </>
  );
}

function renderTwoDocuments() {
  return render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
      <Probe documentPath="plans" />
    </DocNoticesProvider>,
  );
}

test('the notices are read again on a sync-status signal and not on other signals', async () => {
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
  );
  await waitFor(() => expect(listCalls).toBe(1));

  serverNotices = [notice('n-notes', 'notes')];
  act(() => emitDocumentsChanged(['files']));
  act(() => emitDocumentsChanged(['sync-status']));

  await waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-notes'));
  expect(listCalls).toBe(2);
});

test('every page of notices is shown, not only the first', async () => {
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'plans')];
  pageSize = 2;
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
      <Probe documentPath="plans" />
    </DocNoticesProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('notice-plans').textContent).toBe('n-3'));
  expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2');
  expect(listCalls).toBe(2);
});

test('a page that fails once is asked for again within the same read, and every page is shown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'plans')];
  pageSize = 2;
  failingCursors = new Map([['2', 1]]);
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
      <Probe documentPath="plans" />
    </DocNoticesProvider>,
  );
  await vi.waitFor(() => expect(requests.map((request) => request.cursor)).toEqual([null, '2']));

  await vi.waitFor(() => {
    if (requests.length < 3) vi.advanceTimersByTime(DOC_NOTICES_PAGE_RETRY_MS);
    expect(screen.getByTestId('notice-plans').textContent).toBe('n-3');
  });
  expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2');
  expect(requests.map((request) => request.cursor)).toEqual([null, '2', '2']);
});

test('a page that fails in a way asking again would not mend is asked for once, and the notices already read show at once', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'plans')];
  pageSize = 2;
  pageFailure = { status: 500, code: 'INTERNAL_SERVER_ERROR' };
  failingCursors = new Map([['2', DOC_NOTICES_PAGE_TRIES]]);
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
      <Probe documentPath="plans" />
    </DocNoticesProvider>,
  );

  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2'));
  expect(requests.map((request) => request.cursor)).toEqual([null, '2']);
});

test('a read whose later page keeps failing keeps the notices shown before beside the ones it read, and the next sync-status read shows the whole list', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serverNotices = [notice('n-old', 'plans')];
  pageSize = 2;
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
      <Probe documentPath="plans" />
    </DocNoticesProvider>,
  );
  await vi.waitFor(() => expect(screen.getByTestId('notice-plans').textContent).toBe('n-old'));

  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'plans')];
  failingCursors = new Map([['2', DOC_NOTICES_PAGE_TRIES]]);
  act(() => emitDocumentsChanged(['sync-status']));
  const secondPageAsks = () => requests.filter((request) => request.cursor === '2').length;

  await vi.waitFor(() => {
    if (secondPageAsks() < DOC_NOTICES_PAGE_TRIES)
      vi.advanceTimersByTime(DOC_NOTICES_PAGE_RETRY_MS);
    expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2');
  });
  expect(secondPageAsks()).toBe(DOC_NOTICES_PAGE_TRIES);
  expect(screen.getByTestId('notice-plans').textContent).toBe('n-old');

  act(() => emitDocumentsChanged(['sync-status']));

  await vi.waitFor(() => expect(screen.getByTestId('notice-plans').textContent).toBe('n-3'));
  expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2');
});

test('a dismissal that fails after the brain was left reads no notices again', async () => {
  serverNotices = [notice('n-1', 'notes')];
  const release = Promise.withResolvers<void>();
  dismissal = { release: release.promise, status: 500 };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const view = render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
  );
  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-1'));
  fireEvent.click(screen.getByRole('button', { name: 'dismiss n-1' }));
  const readsBefore = listCalls;

  view.unmount();
  release.resolve();
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());

  expect(listCalls).toBe(readsBefore);
});

test('a dismissed notice is not shown again by a read that answers while its dismissal is being saved, nor by one that started before the dismissal was saved and answers after', async () => {
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes')];
  pageSize = 1;
  const saved = Promise.withResolvers<void>();
  dismissal = { release: saved.promise, status: 200 };
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
  );
  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2'));

  fireEvent.click(screen.getByRole('button', { name: 'dismiss n-1' }));
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'notes')];
  act(() => emitDocumentsChanged(['sync-status']));
  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-2,n-3'));

  const held = Promise.withResolvers<void>();
  heldCursor = { cursor: '1', release: held.promise };
  const before = requests.length;
  act(() => emitDocumentsChanged(['sync-status']));
  await vi.waitFor(() =>
    expect(requests.slice(before).map((request) => request.cursor)).toEqual([null, '1']),
  );
  const overlapping = requests[before + 1];
  heldCursor = null;
  serverNotices = [notice('n-2', 'notes'), notice('n-3', 'notes'), notice('n-4', 'notes')];
  saved.resolve();

  await vi.waitFor(() =>
    expect(screen.getByTestId('notice-notes').textContent).toBe('n-2,n-3,n-4'),
  );
  expect(overlapping?.signal?.aborted).toBe(true);
  held.resolve();
});

test('a provider React mounts, unmounts and mounts again reads the notices, and reads them again on sync-status', async () => {
  serverNotices = [notice('n-1', 'notes')];
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
    { reactStrictMode: true },
  );
  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-1'));

  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes')];
  act(() => emitDocumentsChanged(['sync-status']));

  await vi.waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2'));
});

test('a read that a newer one replaces stops asking for its pages', async () => {
  serverNotices = [notice('n-1', 'notes'), notice('n-2', 'notes'), notice('n-3', 'notes')];
  pageSize = 1;
  const release = Promise.withResolvers<void>();
  heldCursor = { cursor: '1', release: release.promise };
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
  );
  await vi.waitFor(() => expect(requests.map((request) => request.cursor)).toEqual([null, '1']));
  const superseded = requests[1];

  heldCursor = null;
  act(() => emitDocumentsChanged(['sync-status']));
  release.resolve();

  await vi.waitFor(() =>
    expect(screen.getByTestId('notice-notes').textContent).toBe('n-1,n-2,n-3'),
  );
  expect(superseded?.signal?.aborted).toBe(true);
  expect(requests.map((request) => request.cursor)).toEqual([null, '1', null, '1', '2']);
});

test('a document’s banners put a held save first, then the notice whose latest event is newest', async () => {
  serverNotices = [
    { ...notice('older-event', 'notes'), lastAt: '2026-10-20T12:00:00.000Z' },
    { ...notice('newer-event', 'notes'), lastAt: '2026-10-21T12:00:00.000Z' },
    {
      id: 'held',
      path: 'notes',
      file: 'notes.md',
      kind: 'save_held',
      cause: 'not_utf8',
      createdAt: '2026-10-19T12:00:00.000Z',
      lastAt: '2026-10-19T12:00:00.000Z',
      events: 1,
    },
  ];
  render(
    <DocNoticesProvider>
      <Probe documentPath="notes" />
    </DocNoticesProvider>,
  );

  await vi.waitFor(() =>
    expect(screen.getByTestId('notice-notes').textContent).toBe('held,newer-event,older-event'),
  );
});

test('reads the notices on mount and gives each document its own', async () => {
  serverNotices = [notice('n-notes', 'notes'), notice('n-plans', 'plans')];
  renderTwoDocuments();

  await waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-notes'));
  expect(screen.getByTestId('notice-plans').textContent).toBe('n-plans');
});

test('dismissing a held save keeps the document’s kept version', async ({ onTestFinished }) => {
  const response = Promise.withResolvers<void>();
  onTestFinished(response.resolve);
  dismissal = { release: response.promise, status: 200 };
  const kept = notice('n-kept', 'notes');
  serverNotices = [
    kept,
    {
      id: 'n-held',
      path: 'notes',
      file: 'notes.md',
      kind: 'save_held',
      cause: 'keeps_changing',
      createdAt: '2026-10-20T12:00:00.000Z',
      lastAt: '2026-10-20T12:00:00.000Z',
      events: 1,
    },
  ];
  renderTwoDocuments();
  await waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-held,n-kept'));

  fireEvent.click(screen.getByRole('button', { name: 'dismiss n-held' }));
  expect(screen.getByTestId('notice-notes').textContent).toBe('n-kept');
  await waitFor(() => expect(dismissedRequests).toEqual([{ path: 'notes', id: 'n-held' }]));

  serverNotices = [kept, notice('n-plans', 'plans')];
  response.resolve();
  await waitFor(() => expect(screen.getByTestId('notice-plans').textContent).toBe('n-plans'));
  expect(screen.getByTestId('notice-notes').textContent).toBe('n-kept');
});

test('a dismissal hides only that document’s notice, and one the server refuses comes back', async ({
  onTestFinished,
}) => {
  const response = Promise.withResolvers<void>();
  onTestFinished(response.resolve);
  dismissal = { release: response.promise, status: 500 };
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  serverNotices = [notice('n-notes', 'notes'), notice('n-plans', 'plans')];
  renderTwoDocuments();
  await waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-notes'));

  fireEvent.click(screen.getByRole('button', { name: 'dismiss n-notes' }));

  expect(screen.getByTestId('notice-notes').textContent).toBe('none');
  expect(screen.getByTestId('notice-plans').textContent).toBe('n-plans');
  response.resolve();
  await waitFor(() => expect(screen.getByTestId('notice-notes').textContent).toBe('n-notes'));
  expect(warned).toHaveBeenCalledWith(expect.stringContaining('doc-notice-dismiss-failed'));
});

test('outside the provider a document simply has no notice', () => {
  render(<Probe documentPath="notes" />);
  expect(screen.getByTestId('notice-notes').textContent).toBe('none');
});
