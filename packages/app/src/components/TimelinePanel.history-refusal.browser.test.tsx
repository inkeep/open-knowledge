import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, toast: { ...actual.toast, show: vi.fn() } };
});
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

import { editEntry, problemResponse } from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import {
  closeTimelineDiff,
  openTimelineDiff,
  type TimelineDiffView,
} from '@/lib/timeline-diff-store';
import { toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');
const { TimelineDiffPane } = await import('./TimelineDiffPane');

const UNAVAILABLE_COPY = 'Temporarily unavailable, try again.';
const RETRYING_COPY = 'Temporarily unavailable. This will load automatically.';
const ANY_UNAVAILABLE_COPY = /^Temporarily unavailable/;
const UNREADABLE_COPY = 'This version can no longer be read.';
const UNREADABLE_ROW_LABEL = 'No longer readable';
const EARLIER_UNAVAILABLE_COPY =
  "Changes can't be shown because the earlier version is temporarily unavailable. Try again.";
const EARLIER_UNREADABLE_COPY =
  "Changes can't be shown because the earlier version can no longer be read.";
const EARLIER_RETRYING_COPY =
  "Changes can't be shown because the earlier version is temporarily unavailable. This will load automatically.";

const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const FIRST_RETRY_DELAY_MS = 2_000;
const LONGEST_RETRY_DELAY_MS = 30_000;
const SLOW_READ_MS = 10_000;

const NEWER = { version: 'a'.repeat(40), author: 'Alice' };
const OLDER = { version: 'b'.repeat(40), author: 'Bob' };

type Row = typeof NEWER;

function versionContent({ version }: Row): Response {
  return Response.json({ version, content: `${version}\n`, createdAt: '2026-04-17T00:00:00Z' });
}

interface TimelineAnswers {
  readonly list?: () => Response;
  readonly read?: (row: Row) => Response | Promise<Response>;
  readonly rollback?: () => Response;
}

function mockTimeline({
  list = () =>
    Response.json({
      items: [editEntry(NEWER.version, NEWER.author), editEntry(OLDER.version, OLDER.author)],
      nextCursor: null,
    }),
  read = versionContent,
  rollback = () => new Response(null, { status: 200 }),
}: TimelineAnswers): { rollbacks: Row[] } {
  const rollbacks: Row[] = [];
  const rowNamed = (version: string) =>
    [NEWER, OLDER].find((candidate) => candidate.version === version);
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    if (listsDocumentVersions(input)) return Promise.resolve(list());
    const readVersion = readsDocumentVersion(input);
    const readRow = readVersion === null ? undefined : rowNamed(readVersion);
    if (readRow) return Promise.resolve(read(readRow));
    if (String(input).includes('brain:restoreVersion')) {
      const row = rowNamed((JSON.parse(String(init?.body)) as { version: string }).version);
      if (row) rollbacks.push(row);
      return Promise.resolve(rollback());
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as never;
  return { rollbacks };
}

function rowOf({ author }: Row): HTMLElement {
  const row = screen
    .getAllByText(author)
    .map((label) => label.closest<HTMLElement>('[data-testid="timeline-entry"]'))
    .find((candidate) => candidate !== null);
  if (!row) throw new Error(`no timeline row shows ${author}`);
  return row;
}

function openerOf(row: Row): HTMLElement {
  return within(rowOf(row)).getByTestId('timeline-entry-open');
}

function pane(): HTMLElement {
  return screen.getByTestId('timeline-diff-pane');
}

function rowOffersRestore(row: Row): boolean {
  return rowOf(row).querySelector('[data-testid="timeline-entry-restore"]') !== null;
}

async function restoreRow(row: Row): Promise<void> {
  await waitFor(() => expect(rowOf(row)).toBeTruthy());
  const restore = rowOf(row).querySelector<HTMLElement>('[data-testid="timeline-entry-restore"]');
  if (restore === null) throw new Error(`the ${row.author} row offers no restore`);
  restore.focus();
  fireEvent.click(restore);
  if (row === NEWER) return;
  fireEvent.click(await screen.findByTestId('timeline-entry-restore-confirm'));
}

const toastError = vi.mocked(toast.show);

function diffView(row: Row, parent: Row | null): TimelineDiffView {
  return {
    documentPath,
    version: row.version,
    parentVersion: parent?.version ?? null,
    laterEdits: row === NEWER ? 0 : 1,
    authorLabel: row.author,
    timestamp: '2026-04-17T00:00:00.000Z',
  };
}

function paneOf(row: Row) {
  return (
    <TooltipProvider>
      <TimelineDiffPane view={diffView(row, null)} />
    </TooltipProvider>
  );
}

function paneStatus(): HTMLElement {
  return within(screen.getByTestId('timeline-diff-pane')).getByRole('status');
}

function historyUnavailable(): Response {
  return Response.json(
    { defined: true, code: 'HISTORY_UNAVAILABLE', message: 'History unavailable' },
    { status: 503, headers: { 'retry-after': '2' } },
  );
}

function unreadableOnRetry(): () => Response {
  let refused = false;
  return () => {
    if (refused) return publicApiError(410, 'VERSION_UNREADABLE', 'Version unreadable');
    refused = true;
    return historyUnavailable();
  };
}

function enterCloudBrain(): void {
  setBrowserBrainId(CLOUD_BRAIN_ID);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
  publishListedDocuments([documentPath]);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderTimeline(documentPath: string, preview?: { row: Row; parent: Row | null }) {
  const view: TimelineDiffView | null = preview ? diffView(preview.row, preview.parent) : null;
  if (view) openTimelineDiff(view);
  return render(
    <TooltipProvider>
      <TimelineContent documentPath={documentPath} onScreen />
      {view && <TimelineDiffPane view={view} />}
    </TooltipProvider>,
  );
}

let documentPath: string;
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  documentPath = `notes-${crypto.randomUUID()}.md`;
  originalFetch = globalThis.fetch;
  toastError.mockClear();
  vi.stubGlobal('Worker', SourceDiffWorker);
  publishListedDocuments([documentPath]);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  globalThis.fetch = originalFetch;
  closeTimelineDiff();
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', '/');
});

describe('restoring a version from the timeline list', () => {
  test('an unreachable archive asks the user to try again and keeps the restore on offer', async () => {
    const restoring = mockTimeline({
      rollback: () =>
        problemResponse(503, 'urn:openknowledge:error:history-unavailable', 'History unavailable'),
    });
    renderTimeline(documentPath);

    await restoreRow(OLDER);

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError.mock.calls[0]?.[0].description).toBe(UNAVAILABLE_COPY);
    expect(restoring.rollbacks).toEqual([OLDER]);
    expect(rowOffersRestore(OLDER)).toBe(true);
    expect(rowOffersRestore(NEWER)).toBe(true);
  });

  test('an unreadable version says it can no longer be read and stops offering its restore', async () => {
    const restoring = mockTimeline({
      rollback: () =>
        problemResponse(410, 'urn:openknowledge:error:version-unreadable', 'Version unreadable'),
    });
    renderTimeline(documentPath);

    await restoreRow(OLDER);

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError.mock.calls[0]?.[0].description).toBe(UNREADABLE_COPY);
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(false));
    expect(rowOffersRestore(NEWER)).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());
    expect(restoring.rollbacks).toEqual([OLDER]);
    await waitFor(() => expect(document.activeElement).toBe(openerOf(OLDER)));
  });

  test('an unreadable version restored without a confirmation leaves focus on its row', async () => {
    const restoring = mockTimeline({
      rollback: () =>
        problemResponse(410, 'urn:openknowledge:error:version-unreadable', 'Version unreadable'),
    });
    renderTimeline(documentPath);

    await restoreRow(NEWER);

    await waitFor(() => expect(rowOffersRestore(NEWER)).toBe(false));
    expect(restoring.rollbacks).toEqual([NEWER]);
    await waitFor(() => expect(document.activeElement).toBe(openerOf(NEWER)));
  });

  test('an unreadable version labels its row in place of the restore control', async () => {
    mockTimeline({
      rollback: () =>
        problemResponse(410, 'urn:openknowledge:error:version-unreadable', 'Version unreadable'),
    });
    renderTimeline(documentPath);

    await waitFor(() => expect(rowOf(OLDER)).toBeTruthy());
    expect(within(rowOf(OLDER)).queryByText(UNREADABLE_ROW_LABEL)).toBeNull();

    await restoreRow(OLDER);

    await waitFor(() => expect(within(rowOf(OLDER)).getByText(UNREADABLE_ROW_LABEL)).toBeTruthy());
    expect(rowOffersRestore(OLDER)).toBe(false);
    expect(within(rowOf(NEWER)).queryByText(UNREADABLE_ROW_LABEL)).toBeNull();
    expect(rowOffersRestore(NEWER)).toBe(true);
  });
});

describe('previewing a version whose stored history cannot be read', () => {
  test('an unreadable version says so and offers no restore, in the preview or the list', async () => {
    mockTimeline({
      read: (row) =>
        row === OLDER
          ? publicApiError(410, 'VERSION_UNREADABLE', 'Version unreadable')
          : versionContent(row),
    });

    renderTimeline(documentPath, { row: OLDER, parent: null });

    await waitFor(() => expect(screen.getByText(UNREADABLE_COPY)).toBeTruthy());
    expect(screen.queryByText('Diff unavailable')).toBeNull();
    expect(screen.queryByTestId('timeline-diff-restore')).toBeNull();
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(false));
    expect(rowOffersRestore(NEWER)).toBe(true);
  });

  test('an unreachable archive asks the user to try again and keeps the restore on offer', async () => {
    mockTimeline({
      read: () => publicApiError(503, 'HISTORY_UNAVAILABLE', 'History unavailable'),
    });

    renderTimeline(documentPath, { row: OLDER, parent: null });
    const status = within(screen.getByTestId('timeline-diff-pane')).getByRole('status');

    await waitFor(() => expect(screen.getByText(UNAVAILABLE_COPY)).toBeTruthy());
    expect(screen.getByText(UNAVAILABLE_COPY).closest('[role="status"]')).toBe(status);
    expect(screen.queryByText('Diff unavailable')).toBeNull();
    expect(screen.getByTestId('timeline-diff-restore')).toBeTruthy();
    await waitFor(() => expect(rowOf(OLDER)).toBeTruthy());
    expect(rowOffersRestore(OLDER)).toBe(true);
  });

  test('an unreadable earlier version is named as why no changes show, and the version shown stays readable and restorable', async () => {
    mockTimeline({
      read: (row) =>
        row === OLDER
          ? publicApiError(410, 'VERSION_UNREADABLE', 'Version unreadable')
          : versionContent(row),
    });

    renderTimeline(documentPath, { row: NEWER, parent: OLDER });

    await waitFor(() => expect(within(pane()).getByText(EARLIER_UNREADABLE_COPY)).toBeTruthy());
    expect(within(pane()).queryByText(UNREADABLE_COPY)).toBeNull();
    expect(within(pane()).getByText(NEWER.version)).toBeTruthy();
    expect(screen.getByTestId('timeline-diff-restore')).toBeTruthy();
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(false));
    expect(rowOffersRestore(NEWER)).toBe(true);
  });

  test('an unreachable earlier version is named as why no changes show, and the version shown stays readable and restorable', async () => {
    mockTimeline({
      read: (row) =>
        row === OLDER
          ? publicApiError(503, 'HISTORY_UNAVAILABLE', 'History unavailable')
          : versionContent(row),
    });

    renderTimeline(documentPath, { row: NEWER, parent: OLDER });

    await waitFor(() => expect(within(pane()).getByText(EARLIER_UNAVAILABLE_COPY)).toBeTruthy());
    expect(within(pane()).queryByText(UNAVAILABLE_COPY)).toBeNull();
    expect(within(pane()).getByText(NEWER.version)).toBeTruthy();
    expect(screen.getByTestId('timeline-diff-restore')).toBeTruthy();
    await waitFor(() => expect(rowOf(OLDER)).toBeTruthy());
    expect(rowOffersRestore(OLDER)).toBe(true);
  });

  test('an earlier version that fails to load for another reason still shows the version and its restore', async () => {
    mockTimeline({
      read: (row) =>
        row === OLDER ? new Response('upstream exploded', { status: 500 }) : versionContent(row),
    });

    renderTimeline(documentPath, { row: NEWER, parent: OLDER });

    await waitFor(() => expect(within(pane()).getByText('Diff unavailable')).toBeTruthy());
    expect(within(pane()).getByText(NEWER.version)).toBeTruthy();
    expect(screen.getByTestId('timeline-diff-restore')).toBeTruthy();
  });

  test('an unreadable earlier version leaves focus on the restore the preview still offers', async () => {
    let parentAsked = false;
    let answerParent: (response: Response) => void = () => {};
    mockTimeline({
      read: (row) => {
        if (row !== OLDER) return versionContent(row);
        parentAsked = true;
        return new Promise<Response>((resolve) => (answerParent = resolve));
      },
    });

    renderTimeline(documentPath, { row: NEWER, parent: OLDER });
    await waitFor(() => expect(parentAsked).toBe(true));
    const restore = screen.getByTestId('timeline-diff-restore');
    restore.focus();
    expect(document.activeElement).toBe(restore);

    answerParent(publicApiError(410, 'VERSION_UNREADABLE', 'Version unreadable'));

    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(false));
    expect(within(paneStatus()).getByText(EARLIER_UNREADABLE_COPY)).toBeTruthy();
    expect(screen.getByTestId('timeline-diff-restore')).toBe(restore);
    expect(document.activeElement).toBe(restore);
  });

  test('a restore from the preview answered as unreadable takes the restore away', async () => {
    mockTimeline({
      rollback: () =>
        problemResponse(410, 'urn:openknowledge:error:version-unreadable', 'Version unreadable'),
    });

    renderTimeline(documentPath, { row: NEWER, parent: null });

    const restore = await screen.findByTestId('timeline-diff-restore');
    restore.focus();
    fireEvent.click(restore);

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError.mock.calls[0]?.[0].description).toBe(UNREADABLE_COPY);
    await waitFor(() => expect(screen.queryByTestId('timeline-diff-restore')).toBeNull());
    await waitFor(() => expect(rowOffersRestore(NEWER)).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('timeline-diff-close')),
    );
  });
});

describe('previewing a version while the archive is briefly unreachable', () => {
  test('loads the diff on its own once the first retry delay passes', async () => {
    enterCloudBrain();
    let refused = false;
    mockTimeline({
      read: (row) => {
        if (refused) return versionContent(row);
        refused = true;
        return historyUnavailable();
      },
    });

    renderTimeline(documentPath, { row: NEWER, parent: null });

    await waitFor(() => expect(screen.getByText(RETRYING_COPY)).toBeTruthy());
    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());
    expect(screen.queryByText(RETRYING_COPY)).toBeNull();
  });

  test('an earlier version that cannot be reached says the changes load by themselves, and shows them once it can be read', async () => {
    enterCloudBrain();
    let refused = false;
    mockTimeline({
      read: (row) => {
        if (row !== OLDER || refused) return versionContent(row);
        refused = true;
        return historyUnavailable();
      },
    });

    renderTimeline(documentPath, { row: NEWER, parent: OLDER });

    await waitFor(() => expect(within(paneStatus()).getByText(EARLIER_RETRYING_COPY)).toBeTruthy());
    expect(within(pane()).queryByText(EARLIER_UNAVAILABLE_COPY)).toBeNull();
    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());
    expect(within(pane()).queryByText(EARLIER_RETRYING_COPY)).toBeNull();
  });

  test('keeps one refusal on screen through a failed retry and says it loads by itself', async () => {
    enterCloudBrain();
    let reads = 0;
    mockTimeline({
      read: (row) => {
        reads++;
        return reads < 3 ? historyUnavailable() : versionContent(row);
      },
    });

    renderTimeline(documentPath, { row: NEWER, parent: null });
    const status = paneStatus();
    const refusal = await within(status).findByText(ANY_UNAVAILABLE_COPY);
    const refusalText = refusal.firstChild;
    const announced: string[] = [];
    const observer = new MutationObserver(() => announced.push(status.textContent ?? ''));
    observer.observe(status, { childList: true, subtree: true, characterData: true });

    await advance(FIRST_RETRY_DELAY_MS);
    await waitFor(() => expect(reads).toBe(2));

    expect(announced).toEqual([]);
    expect(refusalText?.isConnected).toBe(true);
    expect(refusal.textContent).toBe(RETRYING_COPY);

    await advance(LONGEST_RETRY_DELAY_MS);
    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());
    observer.disconnect();
    expect(paneStatus()).toBe(status);
    expect(status.textContent).not.toMatch(ANY_UNAVAILABLE_COPY);
  });

  test('a version found unreadable on a retry moves focus from the preview restore to close', async () => {
    enterCloudBrain();
    mockTimeline({ read: unreadableOnRetry() });

    renderTimeline(documentPath, { row: NEWER, parent: null });
    await within(paneStatus()).findByText(RETRYING_COPY);
    const restore = screen.getByTestId('timeline-diff-restore');
    restore.focus();
    expect(document.activeElement).toBe(restore);

    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-restore')).toBeNull());
    expect(within(paneStatus()).getByText(UNREADABLE_COPY)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('timeline-diff-close'));
  });

  test('a version found unreadable on a retry moves focus from the row restore to its row', async () => {
    enterCloudBrain();
    mockTimeline({ read: unreadableOnRetry() });

    renderTimeline(documentPath, { row: NEWER, parent: null });
    await within(paneStatus()).findByText(RETRYING_COPY);
    await waitFor(() => expect(rowOffersRestore(NEWER)).toBe(true));
    const restore = rowOf(NEWER).querySelector<HTMLElement>(
      '[data-testid="timeline-entry-restore"]',
    );
    restore?.focus();
    expect(document.activeElement).toBe(restore);

    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(rowOffersRestore(NEWER)).toBe(false));
    expect(rowOffersRestore(OLDER)).toBe(true);
    expect(document.activeElement).toBe(openerOf(NEWER));
  });

  test('a version found unreadable on a retry leaves focus alone when its restore did not hold it', async () => {
    enterCloudBrain();
    mockTimeline({ read: unreadableOnRetry() });

    renderTimeline(documentPath, { row: NEWER, parent: null });
    await within(paneStatus()).findByText(RETRYING_COPY);
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(true));
    const otherRow = openerOf(OLDER);
    otherRow.focus();
    expect(document.activeElement).toBe(otherRow);

    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-restore')).toBeNull());
    expect(rowOffersRestore(NEWER)).toBe(false);
    expect(document.activeElement).toBe(openerOf(OLDER));
  });

  test('waits for a retry slower than the next step instead of sending another request', async () => {
    enterCloudBrain();
    let reads = 0;
    let answerSlowRead: (response: Response) => void = () => {};
    mockTimeline({
      read: (row) => {
        reads++;
        if (reads === 1) return historyUnavailable();
        if (reads === 2) return new Promise<Response>((resolve) => (answerSlowRead = resolve));
        return versionContent(row);
      },
    });

    render(paneOf(NEWER));
    await within(paneStatus()).findByText(RETRYING_COPY);
    await advance(FIRST_RETRY_DELAY_MS);
    await waitFor(() => expect(reads).toBe(2));
    await advance(SLOW_READ_MS);

    answerSlowRead(versionContent(NEWER));
    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());
    expect(reads).toBe(2);
  });

  test('starts the retry ladder over for the next version after one loads', async () => {
    enterCloudBrain();
    const down = new Set<Row>([NEWER, OLDER]);
    const reads = new Map<Row, number>();
    mockTimeline({
      read: (row) => {
        reads.set(row, (reads.get(row) ?? 0) + 1);
        return down.has(row) ? historyUnavailable() : versionContent(row);
      },
    });

    const mounted = render(paneOf(NEWER));
    await within(paneStatus()).findByText(ANY_UNAVAILABLE_COPY);
    for (const attempts of [2, 3, 4]) {
      await advance(LONGEST_RETRY_DELAY_MS);
      await waitFor(() => expect(reads.get(NEWER)).toBe(attempts));
      await within(paneStatus()).findByText(ANY_UNAVAILABLE_COPY);
    }
    down.delete(NEWER);
    await advance(LONGEST_RETRY_DELAY_MS);
    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());

    mounted.rerender(paneOf(OLDER));
    await within(paneStatus()).findByText(ANY_UNAVAILABLE_COPY);
    expect(screen.queryByTestId('timeline-diff-stat')).toBeNull();
    down.delete(OLDER);
    await advance(FIRST_RETRY_DELAY_MS);

    await waitFor(() => expect(screen.getByTestId('timeline-diff-stat')).toBeTruthy());
    expect(reads.get(OLDER)).toBe(2);
  });
});

describe('where keyboard focus lands after a confirmed restore', () => {
  const unreadableRollback = () =>
    problemResponse(410, 'urn:openknowledge:error:version-unreadable', 'Version unreadable');

  async function confirmFrom(restore: HTMLElement, confirmTestId: string): Promise<void> {
    restore.focus();
    fireEvent.click(restore);
    fireEvent.click(await screen.findByTestId(confirmTestId));
    await waitFor(() => expect(screen.queryByTestId(confirmTestId)).toBeNull());
  }

  test('a refused restore from the list leaves focus on the row whose restore was taken away', async () => {
    mockTimeline({ rollback: unreadableRollback });
    renderTimeline(documentPath);
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(true));

    const restore = rowOf(OLDER).querySelector<HTMLElement>(
      '[data-testid="timeline-entry-restore"]',
    );
    if (restore === null) throw new Error('the Bob row offers no restore');
    await confirmFrom(restore, 'timeline-entry-restore-confirm');

    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(openerOf(OLDER)));
  });

  test('a refused restore from the preview leaves focus on the preview close control', async () => {
    mockTimeline({ rollback: unreadableRollback });
    renderTimeline(documentPath, { row: OLDER, parent: null });

    await confirmFrom(
      await screen.findByTestId('timeline-diff-restore'),
      'timeline-diff-restore-confirm',
    );

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-restore')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(within(pane()).getByTestId('timeline-diff-close')),
    );
  });

  test('a successful restore from the list returns focus to the restore control', async () => {
    mockTimeline({});
    renderTimeline(documentPath);
    await waitFor(() => expect(rowOffersRestore(OLDER)).toBe(true));

    const restore = rowOf(OLDER).querySelector<HTMLElement>(
      '[data-testid="timeline-entry-restore"]',
    );
    if (restore === null) throw new Error('the Bob row offers no restore');
    await confirmFrom(restore, 'timeline-entry-restore-confirm');

    expect(restore.isConnected).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(restore));
  });
});
