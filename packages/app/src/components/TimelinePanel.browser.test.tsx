import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { contributor, editEntry, OUTSIDE_CHANGE } from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');
await import('@inkeep/openknowledge-core/local-api');

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  globalThis.fetch = originalFetch;
  closeTimelineDiff();
  cleanup();
  setBrowserBrainId(null);
  queryClient.clear();
});

function listReadsOf(fetchMock: unknown): number {
  return vi
    .mocked(fetchMock as typeof fetch)
    .mock.calls.filter(([input]) => listsDocumentVersions(input)).length;
}

function mockHistory(entries: TimelineEntry[]) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    if (listsDocumentVersions(input)) {
      return Promise.resolve(
        new Response(JSON.stringify({ items: entries, nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as never;
}

function renderTimeline() {
  return renderWithI18n(
    <TooltipProvider>
      <TimelineContent documentPath="notes.md" onScreen />
    </TooltipProvider>,
  );
}

describe('TimelineContent for each brain role', () => {
  test.each([
    { role: 'viewer', restores: 0 },
    { role: 'editor', restores: 1 },
  ] as const)(
    'a Brain $role sees $restores restore controls on a past version',
    async ({ role, restores }) => {
      setBrowserBrainId('11111111-2222-4333-8444-555555555555');
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      publishListedDocuments(['notes.md']);
      mockHistory([editEntry('a'.repeat(40), 'Alice')]);

      renderTimeline();

      await waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      expect(screen.queryAllByRole('button', { name: 'Restore to this point' })).toHaveLength(
        restores,
      );
    },
  );
});

describe('TimelineContent summaries', () => {
  test.each([{ summaries: [] }, { summaries: ['Added introduction', 'Fixed typo'] }])(
    'hides historical commands with $summaries',
    async ({ summaries }) => {
      const marker = 'historical-command-marker';
      const entry = { ...editEntry('a'.repeat(40), 'Alice'), commandPreviews: [marker], summaries };
      mockHistory([entry]);

      renderTimeline();

      const row = await screen.findByTestId('timeline-entry');
      expect(within(row).getByText('Alice')).toBeTruthy();
      expect(row.querySelector('time')?.dateTime).toBe(entry.endedAt);
      expect(row.textContent).not.toContain(marker);
      expect(row.querySelector(`[title*="${marker}"]`)).toBeNull();
      expect(within(row).queryAllByRole('listitem')).toHaveLength(Math.min(1, summaries.length));
    },
  );

  test('expands explicit summaries in submission order', async () => {
    mockHistory([
      { ...editEntry('a'.repeat(40), 'Alice'), summaries: ['Added introduction', 'Fixed typo'] },
    ]);
    renderTimeline();

    expect(await screen.findByText('Added introduction')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }));
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '• Added introduction',
      '• Fixed typo',
    ]);
  });
});

describe('TimelineContent — recorded edits', () => {
  test('a rename period names the page it was renamed from and to, and an edit period names none', async () => {
    mockHistory([
      { ...editEntry('a'.repeat(40), 'Alice'), rename: { from: 'notes/old', to: 'notes/new' } },
      editEntry('b'.repeat(40), 'Bob'),
    ]);

    renderTimeline();

    await waitFor(() => expect(screen.getAllByTestId('timeline-entry')).toHaveLength(2));
    const [renamed, edited] = screen.getAllByTestId('timeline-entry');
    expect(within(renamed).getByText('Alice')).toBeTruthy();
    expect(within(renamed).getByText('Renamed old → new')).toBeTruthy();
    expect(within(edited).getByText('Bob')).toBeTruthy();
    expect(within(edited).queryByText(/^Renamed /)).toBeNull();
  });

  test('a change made on disk reads as an outside change, not as its writer label', async () => {
    mockHistory([{ ...editEntry('a'.repeat(40), 'unused'), contributors: [OUTSIDE_CHANGE] }]);

    renderTimeline();

    await waitFor(() => expect(screen.getByText('Outside change')).toBeTruthy());
    expect(screen.queryByText('File System')).toBeNull();
  });

  test('a change on disk shared with a person keeps the outside-change name in its diff', async () => {
    mockHistory([
      {
        ...editEntry('a'.repeat(40), 'unused'),
        contributors: [OUTSIDE_CHANGE, contributor('alice', 'Alice')],
      },
    ]);

    renderTimeline();
    await waitFor(() => expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(1));

    fireEvent.click(screen.getByTestId('timeline-entry-open'));

    const { result } = renderHook(() => useTimelineDiffView());
    expect(result.current?.authorLabel).toBe('Outside change, Alice');
  });

  test('the panel header has no Save Version control', async () => {
    mockHistory([editEntry('a'.repeat(40), 'Alice')]);

    renderTimeline();

    await waitFor(() => {
      expect(screen.getByText('Alice')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: /save version/i })).toBeNull();
  });
});

describe('TimelineContent — restoring an earlier version', () => {
  test('restoring an earlier version (with later edits) confirms, then restores that version', async () => {
    const earlierVersion = 'c'.repeat(40);
    const rollbackBodies: unknown[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      if (listsDocumentVersions(input)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              nextCursor: null,
              items: [editEntry('a'.repeat(40), 'Alice'), editEntry(earlierVersion, 'Bob')],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('brain:restoreVersion')) {
        rollbackBodies.push(init?.body ? JSON.parse(init.body as string) : null);
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as never;

    renderTimeline();
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());

    fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);

    const confirm = await screen.findByTestId('timeline-entry-restore-confirm');
    expect(rollbackBodies).toHaveLength(0);

    fireEvent.click(confirm);

    await waitFor(() => expect(rollbackBodies).toHaveLength(1));
    expect(rollbackBodies[0]).toEqual({ documentPath: 'notes.md', version: earlierVersion });
  });

  test('dismissing the confirm returns focus to the row control that opened it', async () => {
    mockHistory([editEntry('a'.repeat(40), 'Alice'), editEntry('c'.repeat(40), 'Bob')]);

    renderTimeline();
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());

    const trigger = screen.getAllByTestId('timeline-entry-restore')[1] as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.click(await screen.findByTestId('timeline-entry-restore-cancel'));
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-cancel')).toBeFalsy());

    expect(trigger.isConnected).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe('TimelineContent — rows and states', () => {
  test('an unreachable backend shows a stated error, distinct from an empty history', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 }))) as never;

    renderTimeline();

    await waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());
    expect(screen.queryByText('No history yet')).toBeNull();
  });

  test('a managed skill document shows the empty state without asking for its history', async () => {
    const fetchSpy = vi.fn((input: RequestInfo | URL) =>
      Promise.resolve(
        listsDocumentVersions(input)
          ? publicApiError(400, 'BAD_REQUEST', 'Invalid document name')
          : (documentMetadataAnswer(input) ?? new Response(null, { status: 404 })),
      ),
    );
    globalThis.fetch = fetchSpy as never;

    renderWithI18n(
      <TooltipProvider>
        <TimelineContent documentPath="__skill__/global/daily-standup" onScreen />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText('No history yet')).toBeTruthy());
    expect(screen.queryByText('History unavailable')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a failed history for the previous document does not survive a switch to a skill', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 }))) as never;

    const { rerender } = renderTimeline();
    await waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());

    rerender(
      <TooltipProvider>
        <TimelineContent documentPath="__skill__/global/daily-standup" onScreen />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText('No history yet')).toBeTruthy());
    expect(screen.queryByText('History unavailable')).toBeNull();
  });

  test('a still-loading history for the previous document does not survive a switch to a template', async () => {
    globalThis.fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    ) as never;

    const { rerender } = renderTimeline();
    const loading = await screen.findByText('Loading timeline history');
    expect(loading.closest('[role="status"]')).toBeTruthy();

    rerender(
      <TooltipProvider>
        <TimelineContent documentPath="__template__/daily" onScreen />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText('No history yet')).toBeTruthy());
    expect(screen.queryByText('Loading timeline history')).toBeNull();
  });
});

describe('TimelineContent — the history poll never stacks', () => {
  test('a slow cloud-shaped response keeps at most one request in flight, then resumes', async () => {
    vi.useFakeTimers();
    try {
      const pending: Array<(response: Response) => void> = [];
      const cloudListing = () =>
        new Response(
          JSON.stringify({
            nextCursor: null,
            items: [editEntry('b'.repeat(40), 'Bob'), editEntry('a'.repeat(40), 'Alice')],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        if (listsDocumentVersions(input)) {
          return new Promise<Response>((resolve) => pending.push(resolve));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });
      globalThis.fetch = fetchMock as never;

      renderTimeline();
      await vi.waitFor(() => expect(listReadsOf(fetchMock)).toBe(1));
      expect(pending).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000 * 2);
      });
      expect(listReadsOf(fetchMock)).toBe(1);
      expect(pending).toHaveLength(1);

      pending[0](cloudListing());
      await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      expect(listReadsOf(fetchMock)).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await vi.waitFor(() => expect(listReadsOf(fetchMock)).toBe(2));
      expect(pending).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a refused response names its status in the console, not just in the panel', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    globalThis.fetch = fetchMock as never;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderTimeline();
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());

      await waitFor(() =>
        expect(logged).toHaveBeenCalledWith(
          expect.stringContaining('"event":"ok-timeline-history-request-failed"'),
        ),
      );
      const historyFailure = logged.mock.calls.find(
        (args) =>
          args.length === 1 &&
          String(args[0]).includes('"event":"ok-timeline-history-request-failed"'),
      );
      expect(JSON.parse(String(historyFailure?.[0]))).toMatchObject({
        event: 'ok-timeline-history-request-failed',
        documentPath: 'notes.md',
        errorStatus: 503,
      });
    } finally {
      logged.mockRestore();
    }
  });

  test('a failed first load stays stated while the next read is in flight, until a read succeeds', async () => {
    vi.useFakeTimers();
    try {
      const pending: Array<(response: Response) => void> = [];
      let reads = 0;
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        if (!listsDocumentVersions(input))
          return Promise.resolve(new Response(null, { status: 404 }));
        reads += 1;
        if (reads === 1) return Promise.resolve(new Response(null, { status: 503 }));
        return new Promise<Response>((resolve) => pending.push(resolve));
      }) as never;

      renderTimeline();
      await vi.waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(screen.getByText('History unavailable')).toBeTruthy();
      expect(screen.queryByText('Loading timeline history')).toBeNull();

      pending[0](Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }));
      await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      expect(screen.queryByText('History unavailable')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a collapsed panel loads its history once and polls again only once it is shown', async () => {
    vi.useFakeTimers();
    try {
      mockHistory([editEntry('a'.repeat(40), 'Alice')]);
      const panel = (onScreen: boolean) => (
        <TooltipProvider>
          <TimelineContent documentPath="notes.md" onScreen={onScreen} />
        </TooltipProvider>
      );

      const { rerender } = renderWithI18n(panel(false));
      await vi.waitFor(() => expect(listReadsOf(globalThis.fetch)).toBe(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await expect(
        vi.waitFor(() => expect(listReadsOf(globalThis.fetch)).toBe(2), { timeout: 1_000 }),
      ).rejects.toThrow();

      rerender(panel(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await vi.waitFor(() => expect(listReadsOf(globalThis.fetch)).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a failing response slows the poll rather than tightening the interval', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
      globalThis.fetch = fetchMock as never;

      renderTimeline();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await expect(
        vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 300 }),
      ).rejects.toThrow();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TimelineContent for a page not yet on the server', () => {
  const PAGE_NOT_ON_SERVER = () =>
    publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });

  function watchForText(text: string): { seen: () => boolean; stop: () => void } {
    let seen = document.body.textContent?.includes(text) ?? false;
    const observer = new MutationObserver(() => {
      if (document.body.textContent?.includes(text)) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return { seen: () => seen, stop: () => observer.disconnect() };
  }

  test('reads No history yet while the server has no such page, then shows its entries once it does', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unavailable = watchForText('History unavailable');
    try {
      let reads = 0;
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        if (!listsDocumentVersions(input))
          return Promise.resolve(new Response(null, { status: 404 }));
        reads += 1;
        return Promise.resolve(
          reads === 1
            ? PAGE_NOT_ON_SERVER()
            : Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
        );
      }) as never;

      renderTimeline();
      await vi.waitFor(() => expect(screen.getByText('No history yet')).toBeTruthy());
      expect(reads).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      expect(reads).toBe(2);
      expect(screen.queryByText('No history yet')).toBeNull();
      expect(unavailable.seen()).toBe(false);
      expect(
        logged.mock.calls.some((args) =>
          String(args[0]).includes('"event":"ok-timeline-history-request-failed"'),
        ),
      ).toBe(false);
    } finally {
      unavailable.stop();
      logged.mockRestore();
      vi.useRealTimers();
    }
  });

  test.each([
    {
      failure: 'a server error',
      answer: () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error'),
    },
    {
      failure: 'a brain the server does not have',
      answer: () => publicApiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' }),
    },
    { failure: 'a missing route', answer: () => new Response(null, { status: 404 }) },
  ])('$failure still reads History unavailable', async ({ answer }) => {
    const unavailable = watchForText('History unavailable');
    try {
      globalThis.fetch = vi.fn(() => Promise.resolve(answer())) as never;

      renderTimeline();

      await waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());
      expect(screen.queryByText('No history yet')).toBeNull();
      expect(unavailable.seen()).toBe(true);
    } finally {
      unavailable.stop();
    }
  });
});
